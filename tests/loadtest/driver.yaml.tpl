# 假模型 + 发压端，与被测 Pod 分在两个节点，互不抢 CPU。__X__ 由 run.sh 替换
apiVersion: v1
kind: Pod
metadata: {name: __NAME__-driver, namespace: __NS__, labels: {app: __NAME__-driver}}
spec:
  restartPolicy: Never
  nodeName: __NODE_DRV__
  imagePullSecrets: [{name: __PULL__}]
  automountServiceAccountToken: false
  enableServiceLinks: false
  securityContext: {runAsNonRoot: true, runAsUser: 1000}
  containers:
    - name: mock
      image: __IMAGE__
      command: ["node", "/lt/mock-llm.mjs"]
      resources: {requests: {cpu: 200m, memory: 128Mi}, limits: {cpu: "1", memory: 1Gi}}
      volumeMounts: [{name: lt, mountPath: /lt}]
    - name: load
      image: __IMAGE__
      command: ["sleep", "infinity"]
      resources: {requests: {cpu: 200m, memory: 128Mi}, limits: {cpu: "1", memory: 1Gi}}
      volumeMounts: [{name: lt, mountPath: /lt}]
  volumes: [{name: lt, configMap: {name: __NAME__-files}}]
