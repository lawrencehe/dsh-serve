import { BarChart, LineChart } from 'echarts/charts'
import { GridComponent, LegendComponent, TitleComponent, TooltipComponent } from 'echarts/components'
import { init, use, type EChartsCoreOption } from 'echarts/core'
import { SVGRenderer } from 'echarts/renderers'

use([BarChart, LineChart, GridComponent, LegendComponent, TitleComponent, TooltipComponent, SVGRenderer])

/** DSH 只在用户启用预览且有图表记录时加载这个浏览器分块。 */
export function mountChart(host: HTMLDivElement, option: EChartsCoreOption): () => void {
  const chart = init(host, undefined, { renderer: 'svg' })
  const observer = new ResizeObserver(() => chart.resize())
  const dispose = () => {
    observer.disconnect()
    chart.dispose()
  }
  try {
    chart.setOption(option)
    observer.observe(host)
    return dispose
  } catch (error) {
    dispose()
    throw error
  }
}
