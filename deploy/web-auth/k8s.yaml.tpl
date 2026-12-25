# dsh 工作台的账号密码登录代理：取代逐人发 dsh 启动 token 链接。由 render.sh 渲染，参数见 env.example。
#
#   浏览器 ──> Ingress（../ingress.yaml.tpl）──> 本代理 ──> dsh 容器的 Service（:80）
#
# - 代码 proxy.mjs 经 ConfigMap <名字>-code 挂入，用 dsh 镜像自带的 node 跑（不另拉镜像）；改代码后重建 ConfigMap 再 rollout restart（见 README）。
# - Secret <名字>（PROXY_KEY / SESSION_KEY / users.json）由 users.sh apply 生成，不进本文件。
#   PROXY_KEY 同时注入 dsh 容器（DSH_SERVE_PROXY_KEY），dsh 插件 proxy-auth 只认带这个头的请求。
# - 无状态：会话是签名 Cookie，账号文件每 15 秒重读；重启不掉线。
# - /v1/（client-api）在这里一律 403；业务网关走集群内 Service 直连 dsh，不经过本代理。
---
apiVersion: v1
kind: Service
metadata:
  name: ${DSH_SERVE_WEB_AUTH_DEPLOY}
  namespace: ${DSH_SERVE_NAMESPACE}
  labels: {app: ${DSH_SERVE_WEB_AUTH_DEPLOY}}
spec:
  type: ClusterIP
  selector: {app: ${DSH_SERVE_WEB_AUTH_DEPLOY}}
  ports:
    - {name: http, port: 80, targetPort: http, protocol: TCP}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${DSH_SERVE_WEB_AUTH_DEPLOY}
  namespace: ${DSH_SERVE_NAMESPACE}
  labels: {app: ${DSH_SERVE_WEB_AUTH_DEPLOY}}
spec:
  replicas: 1
  strategy: {type: RollingUpdate, rollingUpdate: {maxUnavailable: 0, maxSurge: 1}}
  selector:
    matchLabels: {app: ${DSH_SERVE_WEB_AUTH_DEPLOY}}
  template:
    metadata:
      labels: {app: ${DSH_SERVE_WEB_AUTH_DEPLOY}}
    spec:
      nodeSelector: ${DSH_SERVE_NODE_SELECTOR}
      tolerations: ${DSH_SERVE_TOLERATIONS}
      imagePullSecrets:
        - name: ${DSH_SERVE_IMAGE_PULL_SECRET}
      automountServiceAccountToken: false
      enableServiceLinks: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
      terminationGracePeriodSeconds: 10
      containers:
        - name: proxy
          # 只用镜像里的 node；节点上已有 dsh 镜像时 IfNotPresent 不每次拉
          image: ${DSH_SERVE_IMAGE}
          imagePullPolicy: IfNotPresent
          command: ["node", "/app/proxy.mjs"]
          ports:
            - {name: http, containerPort: ${DSH_SERVE_WEB_AUTH_PORT}, protocol: TCP}
          env:
            - {name: PORT, value: "${DSH_SERVE_WEB_AUTH_PORT}"}
            # 固定连 0 号实例，不用普通 Service：有第二个实例后，普通 Service 会把工作台的请求随机分到各实例
            - {name: UPSTREAM_HOST, value: "${DSH_SERVE_DEPLOY}-0.${DSH_SERVE_DEPLOY}-headless.${DSH_SERVE_NAMESPACE}.svc.cluster.local"}
            - {name: UPSTREAM_PORT, value: "${DSH_SERVE_PORT}"}
            - {name: USERS_FILE, value: /etc/dsh-web-auth/users.json}
            - {name: SESSION_DAYS, value: "${DSH_SERVE_WEB_AUTH_SESSION_DAYS}"}
            - {name: LOGIN_TITLE, value: "${DSH_SERVE_WEB_AUTH_TITLE}"}
            # client-api 的路由前缀；改了插件的 routePrefix 要同步改
            - {name: BLOCKED_PREFIXES, value: "/v1/,/v1"}
            # 监控页能选的实例（Pod 名，逗号分开）；加实例时要改。空 = 不提供选择
            - {name: INSTANCES, value: "${DSH_SERVE_WEB_AUTH_INSTANCES}"}
            - {name: INSTANCE_HOST, value: "{instance}.${DSH_SERVE_DEPLOY}-headless.${DSH_SERVE_NAMESPACE}.svc.cluster.local"}
            # 经营数据统计服务 host:port，/usage 转给它；空 = 没装
            - {name: USAGE_UPSTREAM, value: "${DSH_SERVE_WEB_AUTH_USAGE_UPSTREAM}"}
            - name: PROXY_KEY
              valueFrom: {secretKeyRef: {name: "${DSH_SERVE_WEB_AUTH_DEPLOY}", key: PROXY_KEY}}
            - name: SESSION_KEY
              valueFrom: {secretKeyRef: {name: "${DSH_SERVE_WEB_AUTH_DEPLOY}", key: SESSION_KEY}}
          resources:
            requests: {cpu: 20m, memory: 64Mi}
            limits: {cpu: 500m, memory: 384Mi}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: {drop: [ALL]}
          readinessProbe:
            httpGet: {path: /_auth/healthz, port: http}
            periodSeconds: 10
          livenessProbe:
            httpGet: {path: /_auth/healthz, port: http}
            periodSeconds: 20
          volumeMounts:
            - {name: code, mountPath: /app, readOnly: true}
            # 整个目录挂载（不用 subPath）：subPath 挂的文件在 Secret 更新后不会跟着变。目录挂载约 1 分钟同步进来，代理每 15 秒重读
            - {name: users, mountPath: /etc/dsh-web-auth, readOnly: true}
      volumes:
        - name: code
          configMap: {name: "${DSH_SERVE_WEB_AUTH_DEPLOY}-code"}
        - name: users
          secret:
            secretName: ${DSH_SERVE_WEB_AUTH_DEPLOY}
            items: [{key: users.json, path: users.json}]
