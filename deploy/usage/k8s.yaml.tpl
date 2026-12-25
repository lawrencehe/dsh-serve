# 经营数据统计服务：Service + Deployment（单副本）。由 ../render.sh 渲染，参数见 ../env.example「经营数据」。
#
#   浏览器 ──> 登录代理（/usage）──> 本 Service（集群内，不建公网入口）
#
# - 只读会话库的 client_api_conversations 和各实例的监控流水，写自己的 schema；停掉不影响 dsh。
# - Secret <名字>（DSH_SERVE_USAGE_PG_PASSWORD）和库账号的建法见 README.md。信任头用登录代理那个 Secret。
# 未验证：渲染出的清单还没在真实集群上 apply 过。
---
apiVersion: v1
kind: Service
metadata:
  name: ${DSH_SERVE_USAGE_DEPLOY}
  namespace: ${DSH_SERVE_NAMESPACE}
  labels: {app: ${DSH_SERVE_USAGE_DEPLOY}}
spec:
  type: ClusterIP
  selector: {app: ${DSH_SERVE_USAGE_DEPLOY}}
  ports:
    - {name: http, port: 80, targetPort: http, protocol: TCP}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${DSH_SERVE_USAGE_DEPLOY}
  namespace: ${DSH_SERVE_NAMESPACE}
  labels: {app: ${DSH_SERVE_USAGE_DEPLOY}}
spec:
  # 单副本：统计有库锁，多开也不会写乱，但没有必要
  replicas: 1
  strategy: {type: Recreate}
  selector:
    matchLabels: {app: ${DSH_SERVE_USAGE_DEPLOY}}
  template:
    metadata:
      labels: {app: ${DSH_SERVE_USAGE_DEPLOY}}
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
      terminationGracePeriodSeconds: 30
      containers:
        - name: usage
          image: ${DSH_SERVE_USAGE_IMAGE}
          imagePullPolicy: Always
          ports:
            - {name: http, containerPort: 8080, protocol: TCP}
          env:
            - {name: DSH_SERVE_USAGE_PORT, value: "8080"}
            - {name: DSH_SERVE_USAGE_LOG_ROOT, value: /logs}
            - {name: DSH_SERVE_USAGE_EXCLUDE_PREFIXES, value: "${DSH_SERVE_USAGE_EXCLUDE_PREFIXES}"}
            - {name: DSH_SERVE_USAGE_BIZ_RULES, value: '${DSH_SERVE_USAGE_BIZ_RULES}'}
            - {name: DSH_SERVE_SESSION_PG_HOST, value: "${DSH_SERVE_SESSION_PG_HOST}"}
            - {name: DSH_SERVE_SESSION_PG_PORT, value: "${DSH_SERVE_SESSION_PG_PORT}"}
            - {name: DSH_SERVE_SESSION_PG_DATABASE, value: "${DSH_SERVE_SESSION_PG_DATABASE}"}
            - {name: DSH_SERVE_USAGE_PG_USER, value: "${DSH_SERVE_USAGE_PG_USER}"}
            - name: DSH_SERVE_USAGE_PG_PASSWORD
              valueFrom: {secretKeyRef: {name: "${DSH_SERVE_USAGE_DEPLOY}", key: DSH_SERVE_USAGE_PG_PASSWORD}}
            - name: DSH_SERVE_PROXY_KEY
              valueFrom: {secretKeyRef: {name: "${DSH_SERVE_WEB_AUTH_DEPLOY}", key: PROXY_KEY}}
          resources:
            requests: {cpu: 20m, memory: 96Mi}
            limits: {cpu: "1", memory: 512Mi}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: {drop: [ALL]}
          readinessProbe:
            httpGet: {path: /healthz, port: http}
            periodSeconds: 10
          livenessProbe:
            httpGet: {path: /healthz, port: http}
            periodSeconds: 20
          volumeMounts:
            # 每个实例一行，只挂 logs 子目录、只读。不要挂整个 instances/：里面有凭据文件。加实例时照着加一行
            - {name: nas, mountPath: /logs/${DSH_SERVE_DEPLOY}-0, subPath: ${DSH_SERVE_NAS_SUBDIR}/instances/${DSH_SERVE_DEPLOY}-0/logs, readOnly: true}
      volumes:
        - name: nas
          persistentVolumeClaim: {claimName: ${DSH_SERVE_NAS_PV}, readOnly: true}
