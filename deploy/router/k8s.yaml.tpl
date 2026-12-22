# 用户路由组件：Service + Deployment（2 副本，无状态）。由 ../render.sh 渲染，参数见 ../env.example「用户路由」。
#
#   业务网关 ──> 本 Service（集群内，不建公网入口）──> 用户所在的 dsh 实例的 /v1
#
# - 路由表在会话库（DSH_SERVE_SESSION_PG_*）里，表由路由组件启动时自动建；库口令和 Bearer key 用 dsh 容器那两个 Secret。
# - 实例地址：DSH_SERVE_ROUTER_INSTANCE_URL 是模板（StatefulSet 的 Headless Service，{instance} 换成 Pod 名）；
#   DSH_SERVE_ROUTER_INSTANCE_URLS 是固定地址表（JSON），单实例阶段 dsh 还是 Deployment 时用它把实例名指到 dsh 的 Service。两个至少填一个。
# - 停止时等在途的 SSE 结束：terminationGracePeriodSeconds 要大于 DSH_SERVE_ROUTER_SHUTDOWN_SECONDS。
# - 管理用 ../router/route.sh（kubectl exec 进本 Deployment 跑 lib/admin.js）。
# 未验证：本模板经 render.sh 渲染出的清单还没在真实集群上 apply 过（镜像部署过，那次的清单是手工展开的）。
---
apiVersion: v1
kind: Service
metadata:
  name: ${DSH_SERVE_ROUTER_DEPLOY}
  namespace: ${DSH_SERVE_NAMESPACE}
  labels: {app: ${DSH_SERVE_ROUTER_DEPLOY}}
spec:
  type: ClusterIP
  selector: {app: ${DSH_SERVE_ROUTER_DEPLOY}}
  ports:
    - {name: http, port: 80, targetPort: http, protocol: TCP}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${DSH_SERVE_ROUTER_DEPLOY}
  namespace: ${DSH_SERVE_NAMESPACE}
  labels: {app: ${DSH_SERVE_ROUTER_DEPLOY}}
spec:
  replicas: ${DSH_SERVE_ROUTER_REPLICAS}
  strategy: {type: RollingUpdate, rollingUpdate: {maxUnavailable: 0, maxSurge: 1}}
  selector:
    matchLabels: {app: ${DSH_SERVE_ROUTER_DEPLOY}}
  template:
    metadata:
      labels: {app: ${DSH_SERVE_ROUTER_DEPLOY}}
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
      # 比 DSH_SERVE_ROUTER_SHUTDOWN_SECONDS（默认 300，对齐网关的 SSE 上限）多留 30 秒
      terminationGracePeriodSeconds: 330
      containers:
        - name: router
          image: ${DSH_SERVE_ROUTER_IMAGE}
          imagePullPolicy: Always
          ports:
            - {name: http, containerPort: 8080, protocol: TCP}
          env:
            - {name: DSH_SERVE_ROUTER_PORT, value: "8080"}
            - {name: DSH_SERVE_ROUTER_INSTANCE_URL, value: "${DSH_SERVE_ROUTER_INSTANCE_URL}"}
            - {name: DSH_SERVE_ROUTER_INSTANCE_URLS, value: '${DSH_SERVE_ROUTER_INSTANCE_URLS}'}
            - {name: DSH_SERVE_ROUTER_ALERT_RATIO, value: "${DSH_SERVE_ROUTER_ALERT_RATIO}"}
            - {name: DSH_SERVE_ROUTER_ACTIVE_DAYS, value: "${DSH_SERVE_ROUTER_ACTIVE_DAYS}"}
            - {name: DSH_SERVE_ROUTER_REASSIGN_INACTIVE, value: "${DSH_SERVE_ROUTER_REASSIGN_INACTIVE}"}
            - {name: DSH_SERVE_ROUTER_CACHE_SECONDS, value: "${DSH_SERVE_ROUTER_CACHE_SECONDS}"}
            - {name: DSH_SERVE_ROUTER_SHUTDOWN_SECONDS, value: "300"}
            - {name: TZ, value: "${DSH_SERVE_TZ}"}
            - name: DSH_SERVE_CLIENT_API_KEY
              valueFrom: {secretKeyRef: {name: "${DSH_SERVE_DEPLOY}-client-api", key: DSH_SERVE_CLIENT_API_KEY}}
            - {name: DSH_SERVE_SESSION_PG_HOST, value: "${DSH_SERVE_SESSION_PG_HOST}"}
            - {name: DSH_SERVE_SESSION_PG_PORT, value: "${DSH_SERVE_SESSION_PG_PORT}"}
            - {name: DSH_SERVE_SESSION_PG_USER, value: "${DSH_SERVE_SESSION_PG_USER}"}
            - {name: DSH_SERVE_SESSION_PG_DATABASE, value: "${DSH_SERVE_SESSION_PG_DATABASE}"}
            - name: DSH_SERVE_SESSION_PG_PASSWORD
              valueFrom: {secretKeyRef: {name: "${DSH_SERVE_DEPLOY}-session-pg", key: DSH_SERVE_SESSION_PG_PASSWORD}}
          resources:
            requests: {cpu: 50m, memory: 96Mi}
            limits: {cpu: "1", memory: 512Mi}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: {drop: [ALL]}
          # 就绪：库可连，或者缓存里已经有路由（库断开时已缓存的用户还能用）
          readinessProbe:
            httpGet: {path: /readyz, port: http}
            # /readyz 不等库、立即返回；超时放宽到 3 秒，防 CPU 被限流时误摘
            periodSeconds: 5
            timeoutSeconds: 3
          livenessProbe:
            httpGet: {path: /healthz, port: http}
            periodSeconds: 20
          lifecycle:
            # 先等几秒让 Service 摘掉本 Pod，再发 SIGTERM
            preStop: {exec: {command: ["sleep", "5"]}}
