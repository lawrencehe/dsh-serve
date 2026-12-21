// 对比两份堆快照，按（类型, 构造器名）汇总个数和自身大小的增量。
// node --max-old-space-size=8000 heapdiff.mjs <前.heapsnapshot> <后.heapsnapshot> [前 N 行，默认 40]
import { readFileSync } from 'node:fs'
function load(f) {
  const s = JSON.parse(readFileSync(f, 'utf8')), m = s.snapshot.meta, F = m.node_fields.length
  const iType = m.node_fields.indexOf('type'), iName = m.node_fields.indexOf('name'), iSize = m.node_fields.indexOf('self_size')
  const types = m.node_types[iType], agg = new Map(); let total = 0
  for (let i = 0; i < s.nodes.length; i += F) {
    const t = types[s.nodes[i + iType]]
    let name = t === 'object' || t === 'native' || t === 'closure' ? s.strings[s.nodes[i + iName]] : '(' + t + ')'
    if (name.length > 80) name = name.slice(0, 80) + '…'
    const k = t + '\t' + name, a = agg.get(k) || [0, 0]; a[0]++; a[1] += s.nodes[i + iSize]; total += s.nodes[i + iSize]; agg.set(k, a)
  }
  return { agg, total, count: s.nodes.length / F }
}
const [A, B] = [load(process.argv[2]), load(process.argv[3])], n = +(process.argv[4] || 40)
const rows = [...new Set([...A.agg.keys(), ...B.agg.keys()])].map(k => { const a = A.agg.get(k) || [0, 0], b = B.agg.get(k) || [0, 0]; return [k, b[0] - a[0], b[1] - a[1], b[0]] })
rows.sort((x, y) => y[2] - x[2])
const mb = x => (x / 1048576).toFixed(2)
console.log('总自身大小 MB', mb(A.total), '→', mb(B.total), '增', mb(B.total - A.total), '；对象数', A.count, '→', B.count)
console.log('增量MB\t增个数\t后个数\t类型\t名称')
for (const r of rows.slice(0, n)) console.log(mb(r[2]) + '\t' + r[1] + '\t' + r[3] + '\t' + r[0])
