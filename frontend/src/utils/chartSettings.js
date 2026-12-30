// What the visitor changed on the chart, kept in this browser so a refresh or the next visit opens
// the same way. Shared by the full chart and the open-source one.
const SOURCE_KEY = 'spot.chartSource'; // which chart: 'manifest' or 'real' (All DEXs, the default, isn't stored)
const SETTINGS_KEY = 'spot.chart';     // { interval, timezone, studies: TradingView study template (indicators, scale) }
const SOURCES = ['manifest', 'amm', 'real'];

export function savedChartSource() {
  try {
    const v = localStorage.getItem(SOURCE_KEY);
    return SOURCES.includes(v) ? v : 'amm';
  } catch {
    return 'amm';
  }
}
export function saveChartSource(source) {
  try {
    if (source === 'amm') localStorage.removeItem(SOURCE_KEY); else localStorage.setItem(SOURCE_KEY, source);
  } catch { /* storage unavailable: lasts until the page closes */ }
}

export function savedChartSettings() {
  try {
    const v = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}
export function saveChartSettings(changes) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...savedChartSettings(), ...changes }));
  } catch { /* storage unavailable */ }
}
