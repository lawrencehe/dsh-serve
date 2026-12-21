# dsh 用的 NAS：静态 PV + PVC（以阿里云 NAS 的 CSI 驱动为例，参数见 env.example）。
# 挂 NAS 的一个目录，用 subPath 取子目录；NAS 根目录不能改属主和权限，数据都放子目录。
# nolock：文件锁只在本节点有效，不要让两个 Pod 写同一个文件。
# Retain：删 PVC 不会删数据。建议在存储侧打开回收站。
---
apiVersion: v1
kind: PersistentVolume
metadata:
  name: ${DSH_SERVE_NAS_PV}
  labels: {app: ${DSH_SERVE_DEPLOY}}
spec:
  capacity: {storage: ${DSH_SERVE_NAS_SIZE}}
  accessModes: [ReadWriteMany]
  persistentVolumeReclaimPolicy: Retain
  storageClassName: ""
  claimRef: {namespace: ${DSH_SERVE_NAMESPACE}, name: ${DSH_SERVE_NAS_PV}}
  mountOptions: ${DSH_SERVE_NAS_MOUNT_OPTIONS}
  csi:
    driver: ${DSH_SERVE_NAS_CSI_DRIVER}
    volumeHandle: ${DSH_SERVE_NAS_PV}
    volumeAttributes:
      server: "${DSH_SERVE_NAS_SERVER}"
      path: "${DSH_SERVE_NAS_PATH}"
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: ${DSH_SERVE_NAS_PV}
  namespace: ${DSH_SERVE_NAMESPACE}
  labels: {app: ${DSH_SERVE_DEPLOY}}
spec:
  accessModes: [ReadWriteMany]
  storageClassName: ""
  volumeName: ${DSH_SERVE_NAS_PV}
  resources: {requests: {storage: ${DSH_SERVE_NAS_SIZE}}}
