// 压测探针：NODE_OPTIONS --require 进 dsh 主进程，在 :9099 给出事件循环延迟、CPU、内存；/snap 写一份堆快照到 PROBE_DIR。只用于压测 Pod。
if (process.argv.includes('--profile') && process.argv.includes('web')) {
  const http = require('node:http'), { monitorEventLoopDelay, performance } = require('node:perf_hooks'), v8 = require('node:v8'), vm = require('node:vm'), fs = require('node:fs')
  const h = monitorEventLoopDelay({ resolution: 10 }); h.enable()
  let elu = performance.eventLoopUtilization(), cpu = process.cpuUsage(), t = performance.now()
  const cg = f => { try { return +fs.readFileSync('/sys/fs/cgroup/' + f, 'utf8') } catch { return 0 } }
  const mb = x => Math.round(x / 1048576)
  http.createServer((q, r) => {
    if (q.url.startsWith('/snap')) { const f = v8.writeHeapSnapshot((process.env.PROBE_DIR || '/tmp') + '/heap-' + Date.now() + '.heapsnapshot'); return r.end(JSON.stringify(f)) }
    if (q.url.startsWith('/gc')) { v8.setFlagsFromString('--expose_gc'); const gc = vm.runInNewContext('gc'); gc(); gc() }
    const now = performance.now(), e = performance.eventLoopUtilization(elu), c = process.cpuUsage(cpu), m = process.memoryUsage()
    r.end(JSON.stringify({ secs: Math.round((now - t) / 1000), elu: +e.utilization.toFixed(3), cores: +((c.user + c.system) / 1000 / (now - t)).toFixed(2), eldP50: +(h.percentile(50) / 1e6).toFixed(1), eldP99: +(h.percentile(99) / 1e6).toFixed(1), eldMax: Math.round(h.max / 1e6), rss: mb(m.rss), heap: mb(m.heapUsed), ext: mb(m.external), cgroup: mb(cg('memory.current')), peak: mb(cg('memory.peak')) }))
    if (q.url.includes('reset')) { h.reset(); elu = performance.eventLoopUtilization(); cpu = process.cpuUsage(); t = now }
  }).on('error', () => {}).listen(9099, process.env.POD_IP || '0.0.0.0')
}
