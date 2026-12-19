const RAW_MARKER = Symbol("stackio.raw");

const ESCAPE_MAP = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;"
};

export function escape(value) {
  if (value === null || value === undefined) {
    return "";
  }
  return String(value).replace(/[&<>"']/g, (ch) => ESCAPE_MAP[ch]);
}

export function raw(value) {
  return Object.freeze({
    [RAW_MARKER]: true,
    value: value === null || value === undefined ? "" : String(value)
  });
}

export function html(strings, ...values) {
  let out = strings[0];
  for (let i = 0; i < values.length; i += 1) {
    const val = values[i];
    if (val && typeof val === "object" && val[RAW_MARKER] === true) {
      out += val.value;
    } else {
      out += escape(val);
    }
    out += strings[i + 1];
  }
  return out;
}
