# 压测专用 Pod，跑完即删（run.sh down）。不挂真实密钥、不挂持久卷、不建 Service / Ingress。__X__ 由 run.sh 替换
apiVersion: v1
kind: Pod
metadata: {name: __NAME__, namespace: __NS__, labels: {app: __NAME__}}
spec:
  restartPolicy: Never
  nodeName: __NODE_DSH__
  imagePullSecrets: [{name: __PULL__}]
  automountServiceAccountToken: false
  enableServiceLinks: false
  securityContext: {runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000}
  initContainers:
    - name: wait-files
      image: __IMAGE__
      # run.sh 把脱敏后的插件目录解到数据目录，再放一个标记文件
      command: ["sh", "-c", "until [ -f '__DSH_HOME__/.lt-ready' ]; do sleep 0.5; done"]
      resources: {requests: {cpu: 10m, memory: 32Mi}, limits: {cpu: 500m, memory: 256Mi}}
      volumeMounts: [{name: data, mountPath: "__DSH_HOME__"}]
  containers:
    - name: dsh
      image: __IMAGE__
      env:
        - {name: POD_IP, valueFrom: {fieldRef: {fieldPath: status.podIP}}}
        - {name: DSH_HOME, value: "__DSH_HOME__"}
        - {name: DSH_PORT, value: "__PORT__"}
        - {name: NODE_OPTIONS, value: "--max-old-space-size=__HEAP__ --require /lt/probe.cjs"}
        - {name: __LLM_KEY_ENV__, value: mock}
        - {name: DSH_SERVE_CLIENT_API_KEY, value: loadtest}
        - {name: DSH_SERVE_PROXY_KEY, value: loadtest-proxy-key-not-a-secret-00000}
        - {name: PROBE_DIR, value: /snap}
      resources:
        requests: {cpu: 300m, memory: 768Mi}
        limits: {cpu: "__CPU__", memory: __MEM__}
      securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
      volumeMounts:
        # 数据目录的路径要和线上一致：拷来的插件目录里有写死这个路径的 file: 依赖
        - {name: data, mountPath: "__DSH_HOME__"}
        # 探针把堆快照写在这里
        - {name: snap, mountPath: /snap}
        - {name: work, mountPath: "__WORKSPACE__"}
        - {name: lt, mountPath: /lt}
        - {name: patch, mountPath: /etc/dsh}
  volumes:
    - {name: data, emptyDir: {sizeLimit: 4Gi}}
    - {name: snap, emptyDir: {sizeLimit: 4Gi}}
    - {name: work, emptyDir: {sizeLimit: 1Gi}}
    - {name: lt, configMap: {name: __NAME__-files}}
    - {name: patch, configMap: {name: __PATCH_CM__, optional: true}}
