// Later: work left for later. The real list is the "## Later" section in the project's note file (CLAUDE.md / AGENTS.md);
// AI Office only reads and shows it, and adds/removes lines when the user asks. Agents write there themselves (via one line in the general rules).
// This file only does text work (file reading/writing is in index.js).

const HEAD = /^#{1,3}\s+later\s*$/i;
const ITEM = /^\s*[-*]\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/;

/** Line range of the section: [heading line, line where the section ends) or null */
function section(lines, head = HEAD) {
  const start = lines.findIndex((l) => head.test(l));
  if (start < 0) return null;
  const level = lines[start].match(/^#+/)[0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const h = lines[i].match(/^(#+)\s/);
    if (h && h[1].length <= level) { end = i; break; }
  }
  return [start, end];
}

/** Items in the "## Later" section (each item is one line) */
export function parseLater(text) {
  const lines = String(text || '').split('\n');
  const s = section(lines);
  if (!s) return [];
  const out = [];
  for (let i = s[0] + 1; i < s[1]; i++) {
    const m = lines[i].match(ITEM);
    if (m) out.push(m[1]);
  }
  return out;
}

/** Append the item to the end of the section; if there is no section, start one at the end of the file */
export function addLater(text, item) {
  const t = String(text || '');
  const line = `- ${String(item).replace(/\s+/g, ' ').trim()}`;
  const lines = t.split('\n');
  const s = section(lines);
  if (!s) return `${t.replace(/\s*$/, '')}${t.trim() ? '\n\n' : ''}## Later\n\n${line}\n`;
  // After the section's last item (or after the heading with a blank line if none)
  let at = s[0] + 1;
  for (let i = s[0] + 1; i < s[1]; i++) if (ITEM.test(lines[i])) at = i + 1;
  if (at === s[0] + 1) { lines.splice(at, 0, '', line); return lines.join('\n'); }
  lines.splice(at, 0, line);
  return lines.join('\n');
}

/** Remove the item from the section (first line with the same text); null if not found */
export function removeLater(text, item) {
  const lines = String(text || '').split('\n');
  const s = section(lines);
  if (!s) return null;
  for (let i = s[0] + 1; i < s[1]; i++) {
    const m = lines[i].match(ITEM);
    if (m && m[1] === item) { lines.splice(i, 1); return lines.join('\n'); }
  }
  return null;
}

// Block added to the general rule files (when the user says "Turn on"); recognised by its markers, "Turn off" removes only this block
const OPEN = '<!-- ai-office:later -->', CLOSE = '<!-- /ai-office:later -->';
export const LATER_RULE = `${OPEN}
## Work left for later
When the user leaves something for later, or you stop with something still open that they should come back to, add one short line for it under a \`## Later\` heading in the project's notes file (CLAUDE.md in the project folder, or AGENTS.md if the project uses that). Create the heading if it is missing. Write the line in the language the user speaks with you. When an item is done or the user drops it, delete its line.
${CLOSE}`;
export const hasRule = (text) => String(text || '').includes(OPEN);
/** Is the block in the file the same as the current text (if an old text is found, "Update" is offered) */
export const ruleCurrent = (text) => String(text || '').includes(LATER_RULE);
/** Add the block; if a block with old text exists, replace it with the current one */
export function addRule(text) {
  const t = String(text || '');
  if (ruleCurrent(t)) return t;
  const rest = hasRule(t) ? removeRule(t) : t;
  return `${rest.replace(/\s*$/, '')}${rest.trim() ? '\n\n' : ''}${LATER_RULE}\n`;
}
export function removeRule(text) {
  const t = String(text || '');
  const a = t.indexOf(OPEN), b = t.indexOf(CLOSE);
  if (a < 0 || b < a) return t;
  const before = t.slice(0, a).replace(/\s*$/, ''), after = t.slice(b + CLOSE.length).replace(/^\s*/, '').replace(/\s*$/, '');
  const rest = [before, after].filter(Boolean).join('\n\n');
  return rest ? `${rest}\n` : '';
}
