export type PanesPlace = { anchor: string; split: 'right' | 'below' }

type Rect = [number, number, number, number] // x, y, width, height as shares of the window
type Layout = { rect: Rect; block_id?: string; split?: { before: Layout; after: Layout } }
type View = { layers?: { layout?: Layout }[] } | null | undefined
type Size = { columns?: number; rows?: number; cell_width_px?: number; cell_height_px?: number } | null | undefined

const leaves = (node: Layout, out: Map<string, Rect>) => {
  if (node.block_id) out.set(node.block_id, node.rect)
  if (node.split) {
    leaves(node.split.before, out)
    leaves(node.split.after, out)
  }

  return out
}

// Where the next pane goes, from the window's layout as it is now: the first
// splits the session's pane, later ones the largest pane already open, each along
// its longer side as drawn, so a tall window stacks and a wide one tiles.
export const choosePlace = (
  view: View,
  size: Size,
  session: string,
  open: string[],
  min = { cols: 45, rows: 10 }, // a pane narrower than this wraps every command
): PanesPlace | undefined => {
  if (!size?.columns || !size.rows) return undefined
  const rects = new Map<string, Rect>()
  for (const layer of view?.layers ?? []) if (layer.layout) leaves(layer.layout, rects)
  const mine = rects.get(session)
  if (!mine) return undefined
  // The window in cells, and how much taller than wide a cell is drawn.
  const cols = size.columns / mine[2]
  const rows = size.rows / mine[3]
  const cell = (size.cell_height_px || 2) / (size.cell_width_px || 1)
  const fit = (anchor: string): (PanesPlace & { area: number }) | undefined => {
    const rect = rects.get(anchor)
    if (!rect) return undefined
    const c = rect[2] * cols
    const r = rect[3] * rows
    const canRight = c / 2 >= min.cols
    const canBelow = r / 2 >= min.rows
    const isWide = c >= r * cell
    if (canRight && (isWide || !canBelow)) return { anchor, split: 'right', area: c * r }
    if (canBelow) return { anchor, split: 'below', area: c * r }

    return undefined
  }
  const here = open.filter(id => rects.has(id))
  const best =
    here.length === 0
      ? fit(session)
      : here
          .map(fit)
          .filter((p): p is PanesPlace & { area: number } => p !== undefined)
          .sort((a, b) => b.area - a.area)[0]

  return best && { anchor: best.anchor, split: best.split }
}
