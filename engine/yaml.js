// Minimal YAML subset — enough for scenario files, with no dependencies.
//
// Supported: block mappings and sequences (indentation based), `- key: v`
// mappings inside sequences, flow sequences/mappings ([a, [b, c]], {a: 1}),
// comments, quoted strings, null/~, booleans, numbers. Dates stay strings.
// Not supported: anchors, tags, multi-line scalars, multi-document streams.

/** @param {string} s */
function stripComment(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '\\' && q === '"') i++;
      else if (c === q) q = null;
    } else if (c === '"' || c === "'") q = c;
    else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i);
  }
  return s;
}

/** @param {string} t */
export function parseScalar(t) {
  t = t.trim();
  if (t === '' || t === '~' || t === 'null' || t === 'Null' || t === 'NULL') return null;
  if (t === 'true' || t === 'True') return true;
  if (t === 'false' || t === 'False') return false;
  if (t[0] === '"') return JSON.parse(t);
  if (t[0] === "'") return t.slice(1, -1).replace(/''/g, "'");
  if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t)) return Number(t);
  return t;
}

/** Parse a flow collection / scalar starting at s[pos]. */
function parseFlow(s) {
  let i = 0;
  const ws = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  function value() {
    ws();
    if (s[i] === '[') {
      i++; const arr = [];
      ws(); if (s[i] === ']') { i++; return arr; }
      for (;;) {
        arr.push(value()); ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === ']') { i++; return arr; }
        throw new Error(`YAML flow: expected , or ] in ${s}`);
      }
    }
    if (s[i] === '{') {
      i++; const obj = {};
      ws(); if (s[i] === '}') { i++; return obj; }
      for (;;) {
        ws();
        const k = token(':');
        if (s[i] !== ':') throw new Error(`YAML flow: expected : in ${s}`);
        i++;
        obj[String(parseScalar(k))] = value(); ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === '}') { i++; return obj; }
        throw new Error(`YAML flow: expected , or } in ${s}`);
      }
    }
    return parseScalar(token());
  }
  function token(extraStop = '') {
    ws();
    const start = i;
    if (s[i] === '"' || s[i] === "'") {
      const q = s[i++];
      while (i < s.length && s[i] !== q) { if (s[i] === '\\' && q === '"') i++; i++; }
      i++;
      return s.slice(start, i);
    }
    while (i < s.length && !',]}'.includes(s[i]) && !(extraStop && s[i] === extraStop && /[\s]/.test(s[i + 1] ?? ' '))) i++;
    return s.slice(start, i).trim();
  }
  const v = value(); ws();
  if (i < s.length) throw new Error(`YAML flow: trailing characters in ${s}`);
  return v;
}

function parseValueText(t) {
  t = t.trim();
  if (t[0] === '[' || t[0] === '{') return parseFlow(t);
  return parseScalar(t);
}

/** Find "key: rest" split position (colon followed by space/end, outside quotes). */
function splitKey(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === '[' || c === '{') return -1;
    if (c === ':' && (i + 1 === s.length || s[i + 1] === ' ')) return i;
  }
  return -1;
}

/**
 * @param {string} text
 * @returns {any}
 */
export function parseYAML(text) {
  const lines = [];
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const noC = stripComment(raw).replace(/\s+$/, '');
    if (!noC.trim() || noC.trim() === '---') continue;
    const indent = noC.length - noC.trimStart().length;
    lines.push({ indent, text: noC.trim() });
  }
  let p = 0;

  function parseBlock(indent) {
    if (p >= lines.length) return null;
    if (lines[p].text.startsWith('- ') || lines[p].text === '-') return parseSeq(lines[p].indent);
    return parseMap(lines[p].indent);
  }

  function parseSeq(indent) {
    const arr = [];
    while (p < lines.length && lines[p].indent === indent && (lines[p].text.startsWith('- ') || lines[p].text === '-')) {
      const rest = lines[p].text.slice(1).trim();
      if (rest === '') {
        p++;
        arr.push(p < lines.length && lines[p].indent > indent ? parseBlock(lines[p].indent) : null);
      } else if (splitKey(rest) > 0) {
        // "- key: v" — mapping whose first key sits after the dash
        const virt = indent + (lines[p].text.length - rest.length);
        lines[p] = { indent: virt, text: rest };
        arr.push(parseMap(virt));
      } else {
        p++;
        arr.push(parseValueText(rest));
      }
    }
    return arr;
  }

  function parseMap(indent) {
    const obj = {};
    while (p < lines.length && lines[p].indent === indent) {
      const { text } = lines[p];
      if (text.startsWith('- ')) break;
      const k = splitKey(text);
      if (k < 0) throw new Error(`YAML: expected "key: value" at: ${text}`);
      const key = String(parseScalar(text.slice(0, k)));
      const rest = text.slice(k + 1).trim();
      p++;
      if (rest === '') {
        if (p < lines.length && lines[p].indent > indent) obj[key] = parseBlock(lines[p].indent);
        else if (p < lines.length && lines[p].indent === indent && lines[p].text.startsWith('- ')) obj[key] = parseSeq(indent);
        else obj[key] = null;
      } else {
        obj[key] = parseValueText(rest);
      }
    }
    return obj;
  }

  const out = parseBlock(0);
  if (p < lines.length) throw new Error(`YAML: unexpected indentation at: ${lines[p].text}`);
  return out;
}

// ---------------------------------------------------------------------------
// serializer
// ---------------------------------------------------------------------------

function fmtScalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  if (s === '' || /^[\s\-?:,\[\]{}#&*!|>'"%@`]/.test(s) || /[:#]\s|:$|\s$/.test(s) ||
      typeof parseScalar(s) !== 'string' || /[\n"\\]/.test(s)) return JSON.stringify(s);
  return s;
}

const isScalar = (v) => v === null || typeof v !== 'object';
const isFlowable = (v) => Array.isArray(v) && v.every((x) => isScalar(x) || (Array.isArray(x) && x.every(isScalar)));
const flow = (v) => (Array.isArray(v) ? `[${v.map(flow).join(', ')}]` : fmtScalar(v));

/**
 * @param {any} v
 * @param {number} [indent]
 * @returns {string}
 */
export function toYAML(v, indent = 0) {
  const pad = ' '.repeat(indent);
  if (isScalar(v)) return pad + fmtScalar(v) + '\n';
  if (Array.isArray(v)) {
    if (!v.length) return pad + '[]\n';
    let out = '';
    for (const item of v) {
      if (isScalar(item) || isFlowable(item)) out += `${pad}- ${flow(item)}\n`;
      else {
        const inner = toYAML(item, indent + 2);
        out += `${pad}- ${inner.slice(indent + 2)}`;
      }
    }
    return out;
  }
  let out = '';
  for (const [k, val] of Object.entries(v)) {
    if (val === undefined) continue;
    const key = fmtScalar(k);
    if (isScalar(val) || isFlowable(val)) out += `${pad}${key}: ${flow(val)}\n`;
    else if (!Array.isArray(val) && !Object.keys(val).length) out += `${pad}${key}: {}\n`;
    else out += `${pad}${key}:\n${toYAML(val, indent + 2)}`;
  }
  return out;
}
