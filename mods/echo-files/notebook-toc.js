export function buildTableOfContents(notebook) {
  const cells = notebook?.cells ?? [];
  const headings = new Map();
  for (const entry of notebook?.outline ?? []) {
    if (entry.level > 0 && !headings.has(entry.cellIndex)) headings.set(entry.cellIndex, entry);
  }
  const roots = [];
  const stack = [];
  for (const cell of cells) {
    const heading = headings.get(cell.index);
    if (heading) {
      while (stack.length && stack[stack.length - 1].level >= heading.level) stack.pop();
      const node = {
        id: `toc-heading-${cell.index}-0`,
        kind: "heading", level: heading.level,
        title: cell.title || heading.title,
        cellIndex: cell.index, unnamed: false, children: [],
      };
      (stack.length ? stack[stack.length - 1].children : roots).push(node);
      stack.push(node);
    } else {
      (stack.length ? stack[stack.length - 1].children : roots).push({
        id: `toc-cell-${cell.index}`,
        kind: "cell", level: null,
        title: cell.title || `Cell ${cell.index + 1}`,
        cellIndex: cell.index, unnamed: !cell.title, children: [],
      });
    }
  }
  return roots;
}

export function visibleTableOfContents(nodes, collapsed = new Set()) {
  const rows = [];
  const visit = (node, depth) => {
    const children = node.children ?? [];
    rows.push({ ...node, depth, hasChildren: children.length > 0 });
    if (!collapsed.has(node.id)) for (const child of children) visit(child, depth + 1);
  };
  for (const node of nodes) visit(node, 0);
  return rows;
}

export function tableOfContentsPath(nodes, id) {
  const path = [];
  const visit = (node) => {
    path.push(node.id);
    if (node.id === id) return true;
    for (const child of node.children ?? []) if (visit(child)) return true;
    path.pop();
    return false;
  };
  for (const node of nodes) if (visit(node)) return [...path];
  return [];
}
