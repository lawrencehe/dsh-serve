# dsh（DeepSeek Harness）web profile：Service + Headless Service + StatefulSet。由 render.sh 渲染，参数见 env.example。
# 公网入口在 ingress.yaml.tpl：先过账号密码登录代理（web-auth/），再到本容器。
# dsh 未经安全审计、带执行命令能力，见 README「安全与限制」。
# 每个 Pod 是一个实例，实例名 = Pod 名（<名字>-0、<名字>-1…）：会话在 PG、附件在对象存储，但进程内状态和实例目录只能有一个写者，
# StatefulSet 保证同名 Pod 不会同时有两个。默认 1 个副本；加副本前先看 docs/DSH-Serve.md 第十七节「多容器」。
# 节点失联时 K8S 不会自动在别处重建（它不能确定旧 Pod 已停）：确认节点真的停了，再 kubectl delete pod <Pod 名> --force。
# 持久化在 NAS（nas.yaml.tpl），子目录：
#   <子目录>/instances/<Pod 名>          → DSH_HOME（只有这个实例写）
#   <子目录>/releases/<版本>/{web,local-plugins} → 插件目录，版本用 plugin-release.sh 建和切换
#   <子目录>/shared/workspace、shared/home → 工作目录、用户主目录（各实例共用）
# 投影缓存也在实例目录里：放临时盘的话 Pod 一重建，工作台旧会话的标题和统计全丢。
# 没列进 volumeMounts 的路径都在容器磁盘上，重启即清空。程序目录（/opt/dsh）不要挂，会盖住镜像里的新版本。
---
apiVersion: v1
kind: Service
metadata:
  name: ${DSH_SERVE_DEPLOY}
  namespace: ${DSH_SERVE_NAMESPACE}
  labels: {app: ${DSH_SERVE_DEPLOY}}
spec:
  type: ClusterIP
  selector: {app: ${DSH_SERVE_DEPLOY}}
  ports:
    - {name: http, port: 80, targetPort: http, protocol: TCP}
---
# 给每个 Pod 固定域名 <Pod 名>.${DSH_SERVE_DEPLOY}-headless：路由组件按实例转发、登录代理固定连 0 号实例都用它。
# Headless Service 不做端口转换，地址要带容器端口 :${DSH_SERVE_PORT}
apiVersion: v1
kind: Service
metadata:
  name: ${DSH_SERVE_DEPLOY}-headless
  namespace: ${DSH_SERVE_NAMESPACE}
  labels: {app: ${DSH_SERVE_DEPLOY}}
spec:
  type: ClusterIP
  clusterIP: None
  # Pod 一有 IP 就登记域名，不等就绪：重启后域名尽早指到新 Pod，不让解析缓存拖慢恢复
  publishNotReadyAddresses: true
  selector: {app: ${DSH_SERVE_DEPLOY}}
  ports:
    - {name: http, port: ${DSH_SERVE_PORT}, targetPort: http, protocol: TCP}
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: ${DSH_SERVE_DEPLOY}
  namespace: ${DSH_SERVE_NAMESPACE}
  labels: {app: ${DSH_SERVE_DEPLOY}}
spec:
  serviceName: ${DSH_SERVE_DEPLOY}-headless
  replicas: 1
  # Parallel：实例之间没有先后依赖；默认的 OrderedReady 在新版本起不来时，改回旧清单也不会自动换掉坏 Pod，要手工删
  podManagementPolicy: Parallel
  updateStrategy: {type: RollingUpdate}
  selector:
    matchLabels: {app: ${DSH_SERVE_DEPLOY}}
  template:
    metadata:
      labels: {app: ${DSH_SERVE_DEPLOY}}
    spec:
      nodeSelector: ${DSH_SERVE_NODE_SELECTOR}
      tolerations: ${DSH_SERVE_TOLERATIONS}
      imagePullSecrets:
        - name: ${DSH_SERVE_IMAGE_PULL_SECRET}
      # 不挂 ServiceAccount token：dsh 会执行模型生成的命令，不给它 K8S 权限
      automountServiceAccountToken: false
      # 不能去掉：Service 名是 dsh 时，K8S 会注入 DSH_PORT=tcp://… 等变量，和 dsh 自己的变量同名
      enableServiceLinks: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        # 只对 Secret、临时卷起作用：NAS 卷（RWX）不会应用 fsGroup，目录属主只靠下面的 own-dsh-home，不要去掉。
        # 用块存储卷时这一行也不能去掉：默认的 Always 每次挂载都把文件改成 660，dsh 的凭据插件会拒绝权限过宽的
        # .credentials.yaml，token 认证起不来，全站 401。
        fsGroupChangePolicy: OnRootMismatch
      terminationGracePeriodSeconds: 30
      # 各子目录是 kubelet 按 subPath 建的，默认属主是 root；dsh 存附件前要对 DSH_HOME chmod 700，非属主报 EPERM，
      # 图片和文件全部上传失败（而且 HTTP 仍是 200）。第一步只改这几层目录的属主，不递归；版本目录在这一步建好，
      # 首次部署不用手工建。第二步用运行用户的身份建好内层挂载点，否则容器运行时会用 root 建。
      # 新增挂载时要同时加进第一步。
      initContainers:
        - name: own-dsh-home
          image: ${DSH_SERVE_IMAGE}
          imagePullPolicy: Always
          command:
            - sh
            - -c
            - mkdir -p /release/web /release/local-plugins && chown 1000:1000 "${DSH_SERVE_DSH_HOME}" "${DSH_SERVE_USER_HOME}" "${DSH_SERVE_WORKSPACE_DIR}" /release /release/web /release/local-plugins
          resources:
            requests: {cpu: 10m, memory: 16Mi}
            limits: {cpu: 100m, memory: 64Mi}
          env:
            - {name: POD_NAME, valueFrom: {fieldRef: {fieldPath: metadata.name}}}
          securityContext:
            runAsUser: 0
            runAsNonRoot: false
            allowPrivilegeEscalation: false
            capabilities: {drop: [ALL], add: [CHOWN]}
          volumeMounts:
            - {name: nas, mountPath: "${DSH_SERVE_DSH_HOME}", subPathExpr: "${DSH_SERVE_NAS_SUBDIR}/instances/$(POD_NAME)"}
            - {name: nas, mountPath: "${DSH_SERVE_USER_HOME}", subPath: "${DSH_SERVE_NAS_SUBDIR}/shared/home"}
            - {name: nas, mountPath: "${DSH_SERVE_WORKSPACE_DIR}", subPath: "${DSH_SERVE_NAS_SUBDIR}/shared/workspace"}
            - {name: nas, mountPath: /release, subPath: "${DSH_SERVE_NAS_SUBDIR}/releases/${DSH_SERVE_RELEASE}"}
        - name: mount-points
          image: ${DSH_SERVE_IMAGE}
          imagePullPolicy: Always
          command: ["mkdir", "-p", "${DSH_SERVE_DSH_HOME}/profiles/web", "${DSH_SERVE_DSH_HOME}/local-plugins"]
          resources:
            requests: {cpu: 10m, memory: 16Mi}
            limits: {cpu: 100m, memory: 64Mi}
          env:
            - {name: POD_NAME, valueFrom: {fieldRef: {fieldPath: metadata.name}}}
          securityContext:
            allowPrivilegeEscalation: false
            capabilities: {drop: [ALL]}
          volumeMounts:
            - {name: nas, mountPath: "${DSH_SERVE_DSH_HOME}", subPathExpr: "${DSH_SERVE_NAS_SUBDIR}/instances/$(POD_NAME)"}
      containers:
        - name: dsh
          image: ${DSH_SERVE_IMAGE}
          # 每次启动都检查镜像：tag 不变（如 latest）时，推了新镜像后重启即升级
          imagePullPolicy: Always
          ports:
            - {name: http, containerPort: ${DSH_SERVE_PORT}, protocol: TCP}
          env:
            - name: POD_IP
              valueFrom: {fieldRef: {fieldPath: status.podIP}}
            # 下面用 $(POD_NAME) 引用它，必须写在前面
            - name: POD_NAME
              valueFrom: {fieldRef: {fieldPath: metadata.name}}
            - name: DSH_HOME
              value: "${DSH_SERVE_DSH_HOME}"
            # 本实例的名字（= Pod 名），和路由表里的实例名一致：会话写入权按它区分实例（插件 session-postgres）。
            # 连同一个库的每个实例必须不同名，否则会互相抢正在回答的会话
            - name: DSH_SERVE_INSTANCE
              value: "$(POD_NAME)"
            - name: DSH_PORT
              value: "${DSH_SERVE_PORT}"
            # 经公网域名、Service 名、本 Pod 的固定域名、port-forward 访问时 /api 信任的 authority；不在名单里的 Host 一律被拒
            - name: DSH_TRUSTED_HOSTS
              value: "${DSH_SERVE_PUBLIC_HOST} ${DSH_SERVE_DEPLOY} ${DSH_SERVE_DEPLOY}.${DSH_SERVE_NAMESPACE} ${DSH_SERVE_DEPLOY}.${DSH_SERVE_NAMESPACE}.svc.cluster.local $(POD_NAME).${DSH_SERVE_DEPLOY}-headless.${DSH_SERVE_NAMESPACE}.svc.cluster.local:${DSH_SERVE_PORT} localhost:${DSH_SERVE_PORT} 127.0.0.1:${DSH_SERVE_PORT}"
            # 公网入口（ingress.yaml.tpl）；日志里的登录链接按它打印
            - name: DSH_PUBLIC_URL
              value: "https://${DSH_SERVE_PUBLIC_HOST}/"
            - name: NODE_OPTIONS
              value: "--max-old-space-size=${DSH_SERVE_NODE_HEAP_MB}"
            # 插件管理器从私有 Git 仓库装插件走 git+ssh：只用这把只读 deploy key、只信挂进来的主机公钥。
            # 变量名不含 KEY / TOKEN 等字样，dsh 起 pnpm / git 子进程时不会把它滤掉（带这些字样的环境变量会被 dsh 去掉）。
            - name: GIT_SSH_COMMAND
              value: "ssh -i /etc/dsh-git/id_ed25519 -o IdentitiesOnly=yes -o UserKnownHostsFile=/etc/dsh-git/known_hosts -o StrictHostKeyChecking=yes -o BatchMode=yes"
            # client-api 插件（接入层，/v1/*）的 Bearer key，业务网关用同一个值。
            # 插件先查凭据文件 refs，没有再读这个环境变量；名字带 KEY，dsh 起子进程时会滤掉，不会进 shell / pnpm 环境
            - name: DSH_SERVE_CLIENT_API_KEY
              valueFrom: {secretKeyRef: {name: "${DSH_SERVE_DEPLOY}-client-api", key: DSH_SERVE_CLIENT_API_KEY}}
            # 登录代理转发时带的信任头的值：插件 proxy-auth 认这个头为 owner。名字带 KEY，dsh 起子进程时滤掉
            - name: DSH_SERVE_PROXY_KEY
              valueFrom: {secretKeyRef: {name: "${DSH_SERVE_WEB_AUTH_DEPLOY}", key: PROXY_KEY}}
            # 会话和 client-api 会话索引存 PG（插件 session-postgres、client-api）。HOST 是总开关：去掉并重启即退回 JSONL 文件，
            # 但切换之后的新会话不会回到文件。所以不要用缺这一段的旧清单发布。
            - name: DSH_SERVE_SESSION_PG_HOST
              value: "${DSH_SERVE_SESSION_PG_HOST}"
            - name: DSH_SERVE_SESSION_PG_PORT
              value: "${DSH_SERVE_SESSION_PG_PORT}"
            - name: DSH_SERVE_SESSION_PG_USER
              value: "${DSH_SERVE_SESSION_PG_USER}"
            - name: DSH_SERVE_SESSION_PG_DATABASE
              value: "${DSH_SERVE_SESSION_PG_DATABASE}"
            # 变量名不能改：dsh 靠 PASSWORD 字样在起 shell 等子进程时滤掉它
            - name: DSH_SERVE_SESSION_PG_PASSWORD
              valueFrom: {secretKeyRef: {name: "${DSH_SERVE_DEPLOY}-session-pg", key: DSH_SERVE_SESSION_PG_PASSWORD}}
            # 附件（图片、文件）以私有桶为准，NAS 上的只是缓存（插件 attachment-oss）。
            # BUCKET 是总开关：去掉并重启即退回只存 NAS。服务端走 ENDPOINT（尽量内网），给浏览器的签名地址用 PUBLIC_ENDPOINT
            - name: DSH_SERVE_ATTACHMENT_OSS_BUCKET
              value: "${DSH_SERVE_ATTACHMENT_OSS_BUCKET}"
            - name: DSH_SERVE_ATTACHMENT_OSS_REGION
              value: "${DSH_SERVE_ATTACHMENT_OSS_REGION}"
            - name: DSH_SERVE_ATTACHMENT_OSS_ENDPOINT
              value: "${DSH_SERVE_ATTACHMENT_OSS_ENDPOINT}"
            - name: DSH_SERVE_ATTACHMENT_OSS_PUBLIC_ENDPOINT
              value: "${DSH_SERVE_ATTACHMENT_OSS_PUBLIC_ENDPOINT}"
            # 变量名不能改：dsh 靠 KEY 字样在起 shell 等子进程时滤掉它
            - name: DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_ID
              valueFrom: {secretKeyRef: {name: "${DSH_SERVE_DEPLOY}-attachment-oss", key: DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_ID}}
            - name: DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_SECRET
              valueFrom: {secretKeyRef: {name: "${DSH_SERVE_DEPLOY}-attachment-oss", key: DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_SECRET}}
          # 模型 key（提供商配置里 apiKeyEnv 引用的那个变量）；Secret 缺失时 Pod 照常起，只是调不了模型
          envFrom:
            - secretRef: {name: "${DSH_SERVE_DEPLOY}-llm", optional: true}
          resources:
            requests: {cpu: "${DSH_SERVE_CPU_REQUEST}", memory: "${DSH_SERVE_MEMORY_REQUEST}"}
            limits: {cpu: "${DSH_SERVE_CPU_LIMIT}", memory: "${DSH_SERVE_MEMORY_LIMIT}"}
          securityContext:
            allowPrivilegeEscalation: false
            capabilities: {drop: [ALL]}
          startupProbe:
            tcpSocket: {port: http}
            periodSeconds: 5
            failureThreshold: 60
          readinessProbe:
            tcpSocket: {port: http}
            periodSeconds: 10
          livenessProbe:
            tcpSocket: {port: http}
            periodSeconds: 20
            failureThreshold: 3
          volumeMounts:
            - {name: nas, mountPath: "${DSH_SERVE_DSH_HOME}", subPathExpr: "${DSH_SERVE_NAS_SUBDIR}/instances/$(POD_NAME)"}
            # 版本目录：只用 plugin-release.sh switch 改，两行要一起变
            - {name: nas, mountPath: "${DSH_SERVE_DSH_HOME}/profiles/web", subPath: "${DSH_SERVE_NAS_SUBDIR}/releases/${DSH_SERVE_RELEASE}/web"}
            - {name: nas, mountPath: "${DSH_SERVE_DSH_HOME}/local-plugins", subPath: "${DSH_SERVE_NAS_SUBDIR}/releases/${DSH_SERVE_RELEASE}/local-plugins"}
            - {name: nas, mountPath: "${DSH_SERVE_WORKSPACE_DIR}", subPath: "${DSH_SERVE_NAS_SUBDIR}/shared/workspace"}
            - {name: nas, mountPath: "${DSH_SERVE_USER_HOME}", subPath: "${DSH_SERVE_NAS_SUBDIR}/shared/home"}
            - {name: tmp, mountPath: /tmp}
            - {name: patch, mountPath: /etc/dsh, readOnly: true}
            - {name: git-ssh, mountPath: /etc/dsh-git, readOnly: true}
      volumes:
        # 部署方补丁，来自 deploy.patch.yml（secrets.sh patch 建和更新）
        - name: patch
          configMap: {name: "${DSH_SERVE_DEPLOY}-patch", optional: true}
        - name: nas
          persistentVolumeClaim:
            claimName: ${DSH_SERVE_NAS_PV}
        - name: tmp
          emptyDir: {sizeLimit: 1Gi}
        # deploy key 私钥 + Git 主机公钥（secrets.sh git 建）。
        # 0440 + fsGroup 1000：属主 root、运行用户经属组可读；ssh 只拒绝「属主是自己且权限过宽」的私钥，所以可用
        - name: git-ssh
          secret: {secretName: "${DSH_SERVE_DEPLOY}-git", defaultMode: 0440, optional: true}
