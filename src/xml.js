// A small XML reader that is just enough for RSS and Atom feeds.
// It handles elements, attributes, text, CDATA and the five XML entities.
// It is deliberately not a general-purpose XML parser: no DTDs, no custom
// entity declarations, no namespace resolution (element names are compared by
// their local name, so "media:thumbnail" matches "thumbnail").

const ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeEntities(value) {
  return String(value ?? "").replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (match, body) => {
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const code = hex ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    const named = ENTITIES[body.toLowerCase()];
    return named ?? match;
  });
}

function localName(name) {
  const trimmed = name.trim().toLowerCase();
  const colon = trimmed.indexOf(":");
  return colon === -1 ? trimmed : trimmed.slice(colon + 1);
}

function findTagEnd(source, from) {
  let quote = "";
  for (let i = from + 1; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ">") return i;
  }
  return -1;
}

function parseAttributes(source) {
  const attrs = {};
  const pattern = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match = pattern.exec(source);
  while (match) {
    const value = match[2] ?? match[3] ?? "";
    attrs[localName(match[1])] = decodeEntities(value);
    match = pattern.exec(source);
  }
  return attrs;
}

export function parseXml(input) {
  const source = String(input ?? "");
  const root = { name: "#document", attrs: {}, children: [], text: "" };
  const stack = [root];
  let i = 0;

  const pushText = (value, raw) => {
    const node = stack[stack.length - 1];
    node.text += raw ? value : decodeEntities(value);
  };

  while (i < source.length) {
    const lt = source.indexOf("<", i);
    if (lt === -1) {
      pushText(source.slice(i));
      break;
    }
    if (lt > i) pushText(source.slice(i, lt));

    if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4);
      i = end === -1 ? source.length : end + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", lt)) {
      const end = source.indexOf("]]>", lt + 9);
      pushText(end === -1 ? source.slice(lt + 9) : source.slice(lt + 9, end), true);
      i = end === -1 ? source.length : end + 3;
      continue;
    }
    if (source.startsWith("<?", lt) || source.startsWith("<!", lt)) {
      const end = source.indexOf(">", lt);
      i = end === -1 ? source.length : end + 1;
      continue;
    }

    const end = findTagEnd(source, lt);
    if (end === -1) {
      pushText(source.slice(lt));
      break;
    }
    const tag = source.slice(lt + 1, end);
    i = end + 1;

    if (tag.startsWith("/")) {
      const name = localName(tag.slice(1));
      for (let depth = stack.length - 1; depth > 0; depth -= 1) {
        if (stack[depth].name === name) {
          stack.length = depth;
          break;
        }
      }
      continue;
    }

    const selfClosing = tag.endsWith("/");
    const body = selfClosing ? tag.slice(0, -1) : tag;
    const space = body.search(/\s/);
    const rawName = space === -1 ? body : body.slice(0, space);
    if (!rawName) continue;

    const node = {
      name: localName(rawName),
      attrs: parseAttributes(space === -1 ? "" : body.slice(space)),
      children: [],
      text: "",
    };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
  }

  return root;
}

export function child(node, name) {
  if (!node) return null;
  const wanted = name.toLowerCase();
  return node.children.find((entry) => entry.name === wanted) ?? null;
}

export function children(node, name) {
  if (!node) return [];
  const wanted = name.toLowerCase();
  return node.children.filter((entry) => entry.name === wanted);
}

export function textOf(node) {
  return node ? decodeEntities(node.text).trim() : "";
}

export function childrenNamed(node, name) {
  return children(node, name);
}
