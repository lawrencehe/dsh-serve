# 假模型（8000）+ 测试 PG（5432）+ 发压端；与被测 Pod 分在两个节点。跑完删掉。__X__ 由 run.sh 替换
apiVersion: v1
kind: Service
metadata: {name: __NAME__-driver, namespace: __NS__, labels: {app: __NAME__-driver}}
spec:
  selector: {app: __NAME__-driver}
  ports: [{name: model, port: 8000}, {name: pg, port: 5432}]
---
apiVersion: v1
kind: Pod
metadata: {name: __NAME__-driver, namespace: __NS__, labels: {app: __NAME__-driver}}
spec:
  restartPolicy: Never
  activeDeadlineSeconds: 21600
  nodeName: __NODE_DRV__
  imagePullSecrets: [{name: __PULL__}]
  automountServiceAccountToken: false
  enableServiceLinks: false
  securityContext: {runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000}
  containers:
    - name: mock
      image: __IMAGE__
      command: ["node", "/lt/mock-llm.mjs"]
      resources: {requests: {cpu: 200m, memory: 128Mi}, limits: {cpu: "1", memory: 1Gi}}
      volumeMounts: [{name: lt, mountPath: /lt}]
    - name: pg
      image: __IMAGE__
      # 现装一个内嵌 PG（npm 包自带二进制），所以这个 Pod 要能访问 npm 源
      command: ["sh", "-c", "cd /pg && npm init -y >/dev/null && npm i --no-audit --no-fund --registry=__NPM_REGISTRY__ embedded-postgres@18.4.0-beta.17 && exec node /lt/pg.mjs"]
      env: [{name: HOME, value: /pg}]
      readinessProbe: {tcpSocket: {port: 5432}, periodSeconds: 2}
      resources: {requests: {cpu: 100m, memory: 256Mi}, limits: {cpu: "1", memory: 1Gi}}
      volumeMounts: [{name: lt, mountPath: /lt}, {name: pg, mountPath: /pg}]
    - name: load
      image: __IMAGE__
      command: ["sleep", "infinity"]
      resources: {requests: {cpu: 200m, memory: 128Mi}, limits: {cpu: "1", memory: 1Gi}}
      volumeMounts: [{name: lt, mountPath: /lt}]
  volumes:
    - {name: lt, configMap: {name: __NAME__}}
    - {name: pg, emptyDir: {sizeLimit: 2Gi}}
