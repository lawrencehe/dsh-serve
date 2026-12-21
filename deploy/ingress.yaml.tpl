# dsh 工作台的公网入口（以阿里云 ALB Ingress 为例；别的 Ingress 控制器换掉 annotations）。
#
# 证书：这里不写 secretName，由 ALB 按域名自动匹配已上传的证书；用别的控制器时在 tls 里加 secretName。
# DNS：给域名加一条指向负载均衡的记录。有泛解析的域名要加精确记录，否则会解析到泛解析的目标。
# 访问控制：后端是账号密码登录代理（web-auth/），登录后才转给 dsh 容器；公网 /v1/（client-api）由代理返回 403。
#   回到直连 dsh（只靠启动 token 链接登录）：把下面 backend 的 Service 名改成 dsh 的 Service。
#
# 回滚：kubectl delete -f deploy/out/ingress.yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: ${DSH_SERVE_DEPLOY}
  namespace: ${DSH_SERVE_NAMESPACE}
  annotations:
    alb.ingress.kubernetes.io/ssl-redirect: "true"
    alb.ingress.kubernetes.io/connection-drain-enabled: "true"
    alb.ingress.kubernetes.io/connection-drain-timeout: "60"
    # 网页端靠 /api/remote.mux（WebSocket）长连接，SSE 回答也是长连接：负载均衡的空闲超时要够长。
    # ALB 的空闲超时配在 AlbConfig 监听上，和别的服务共用同一个 ALB 时改它会影响别人，先确认。
    # 只放行指定来源 IP（填好再启用）；不填就是全公网可达
    # alb.ingress.kubernetes.io/conditions.${DSH_SERVE_WEB_AUTH_DEPLOY}: |
    #   [{"type":"SourceIp","sourceIpConfig":{"values":["<办公网出口IP>/32"]}}]
spec:
  ingressClassName: ${DSH_SERVE_INGRESS_CLASS}
  tls:
    - hosts:
        - ${DSH_SERVE_PUBLIC_HOST}
  rules:
    - host: ${DSH_SERVE_PUBLIC_HOST}
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: ${DSH_SERVE_WEB_AUTH_DEPLOY}
                port:
                  number: 80
