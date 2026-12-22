// 由渲染好的部署清单（deploy/out/k8s.yaml）生成测试用 Deployment：挂载、启动前步骤照搬，去掉全部线上密钥和地址。
// kubectl create --dry-run=client -f k8s.yaml -o json | node variant.mjs '{"name":…,"inst":…,"release":…,"node":…,"pg":true,"oss":false,"local":false}'
// 读环境变量（run.sh 已经从环境文件导出）：命名空间、NAS 子目录、模型 key 的变量名、测试资源的名字前缀 E2E_NAME。
import { readFileSync } from 'node:fs';
const E = process.env, must = (n) => { if (!E[n]) throw new Error('缺环境变量 ' + n); return E[n]; };
const NS = must('DSH_SERVE_NAMESPACE'), SUB = must('DSH_SERVE_NAS_SUBDIR'), LLM = must('DSH_SERVE_LLM_KEY_ENV'), NAME = must('E2E_NAME'), HEAP = must('DSH_SERVE_NODE_HEAP_MB');
const o = { root: 'test/e2e/', inst: 'e2e-0', pg: true, oss: false, local: false, ...JSON.parse(process.argv[2]) };
const docs = readFileSync(0, 'utf8').split(/\n(?=\{)/).map((x) => JSON.parse(x));
const d = docs.flatMap((x) => x.items ?? [x]).find((x) => x.kind === 'StatefulSet');
const labels = { app: o.name };
// 测试用 Deployment：名字和实例目录由参数定，不跟 Pod 名走，换节点重建时目录不变
d.kind = 'Deployment'; for (const k of ['serviceName', 'podManagementPolicy', 'updateStrategy']) delete d.spec[k]; d.spec.strategy = { type: 'Recreate' };
d.metadata = { name: o.name, namespace: NS, labels }; d.spec.selector.matchLabels = labels; d.spec.template.metadata.labels = labels;
const s = d.spec.template.spec;
s.nodeSelector = { 'kubernetes.io/hostname': o.node }; s.tolerations = [{ operator: 'Exists', effect: 'NoSchedule' }];
// 全部挪到 NAS 的测试目录 <子目录>/test/e2e/ 下，换实例名和版本
for (const c of [...s.initContainers, ...s.containers]) for (const m of c.volumeMounts) if (m.name === 'nas') {
  if (m.subPathExpr) { m.subPath = m.subPathExpr.replace('$(POD_NAME)', 'INST'); delete m.subPathExpr; }
  if (!m.subPath?.startsWith(SUB + '/')) throw new Error('挂载不在 NAS 子目录下：' + JSON.stringify(m));
  m.subPath = SUB + '/' + o.root + m.subPath.slice(SUB.length + 1).replace('instances/INST', 'instances/' + o.inst).replace(/releases\/[^/]+/, 'releases/' + o.release);
}
const c = s.containers[0];
const OSS = ['DSH_SERVE_ATTACHMENT_OSS_BUCKET', 'DSH_SERVE_ATTACHMENT_OSS_REGION', 'DSH_SERVE_ATTACHMENT_OSS_ENDPOINT', 'DSH_SERVE_ATTACHMENT_OSS_PUBLIC_ENDPOINT', 'DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_ID', 'DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_SECRET'];
const keep = ['POD_IP', 'POD_NAME', 'DSH_HOME', 'DSH_PORT', 'DSH_TRUSTED_HOSTS', 'DSH_PUBLIC_URL', 'GIT_SSH_COMMAND', ...(o.oss ? OSS : [])];
const extra = { NODE_OPTIONS: '--max-old-space-size=' + HEAP + ' --require /lt/probe.cjs', PROBE_DIR: '/tmp', [LLM]: 'mock', DSH_SERVE_INSTANCE: o.inst, DSH_SERVE_CLIENT_API_KEY: 'loadtest', DSH_SERVE_PROXY_KEY: 'nas-e2e-proxy-key-not-a-secret-0000', // 插件要求不短于 32 字符
  ...(o.pg ? { DSH_SERVE_SESSION_PG_HOST: NAME + '-driver', DSH_SERVE_SESSION_PG_PORT: '5432', DSH_SERVE_SESSION_PG_USER: 'e2e', DSH_SERVE_SESSION_PG_DATABASE: 'dsh_serve', DSH_SERVE_SESSION_PG_PASSWORD: 'nas-e2e-only' } : {}) };
c.env = [...c.env.filter((e) => keep.includes(e.name)), ...Object.entries(extra).map(([name, value]) => ({ name, value }))];
delete c.envFrom;
c.volumeMounts.push({ name: 'lt', mountPath: '/lt' }); s.volumes.push({ name: 'lt', configMap: { name: NAME } });
if (o.pvc) s.volumes.find((v) => v.name === 'nas').persistentVolumeClaim.claimName = o.pvc; // 断网测试：经转发 Pod 挂 NAS
s.volumes.find((v) => v.name === 'patch').configMap = { name: NAME + '-patch' };
if (o.local) { // 对照组：同样的内容放节点本地盘，从 NAS 拷一份
  s.volumes.push({ name: 'disk', emptyDir: { sizeLimit: '8Gi' } });
  const src = s.containers[0].volumeMounts.filter((m) => m.name === 'nas'), rel = SUB + '/' + o.root + 'releases/' + o.release;
  s.initContainers.push({ name: 'copy', image: c.image, command: ['sh', '-c', 'mkdir -p ' + src.map((m) => '/disk/' + m.subPath).join(' ') + ' && cp -a /nas/' + rel + '/. /disk/' + rel + '/'],
    securityContext: c.securityContext, volumeMounts: [{ name: 'nas', mountPath: '/nas' }, { name: 'disk', mountPath: '/disk' }] });
  for (const m of src) m.name = 'disk';
}
// 最后一道检查：除了 git 的只读 deploy key（和 oss:true 时的桶密钥），不许留下任何线上 Secret、库地址
const refs = [...c.env.map((e) => e.valueFrom?.secretKeyRef?.name), ...s.volumes.map((v) => v.secret?.secretName)].filter(Boolean);
const allowed = (n) => n.endsWith('-git') || (o.oss && n.endsWith('-attachment-oss'));
const bad = refs.filter((n) => !allowed(n));
const text = JSON.stringify(d, null, 1);
if (bad.length || (E.DSH_SERVE_SESSION_PG_HOST && text.includes(E.DSH_SERVE_SESSION_PG_HOST)) || (!o.oss && E.DSH_SERVE_ATTACHMENT_OSS_BUCKET && text.includes(E.DSH_SERVE_ATTACHMENT_OSS_BUCKET)))
  throw new Error('测试清单里还有线上密钥、库或桶：' + bad.join(' '));
console.log(text);
