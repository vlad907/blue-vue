import { VERSION } from "./config.ts";

/** Text that is already HTML. Everything else put into a page is escaped. */
export class Html {
  constructor(readonly text: string) {}
  toString() {
    return this.text;
  }
}
type Part = string | number | Html | null | undefined | false | Part[];
const put = (p: Part): string =>
  p instanceof Html ? p.text : Array.isArray(p) ? p.map(put).join("") : p === null || p === undefined || p === false ? "" : String(p).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const html = (s: TemplateStringsArray, ...v: Part[]) => new Html(s.reduce((a, x, i) => a + put(v[i - 1]) + x));

const CSS = `:root{color-scheme:dark;--bg:#090d15;--panel:#111827;--panel-2:#1a2336;--line:#222d43;--line-2:#35435f;--text:#eef2f8;--muted:#93a1b8;--accent:#4c8dff;--ok:#34d399;--bad:#f87171;--warn:#fbbf24}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
header{display:flex;flex-wrap:wrap;align-items:center;gap:8px 20px;padding:14px 20px;background:var(--panel);border-bottom:1px solid var(--line)}header b{font-size:18px;margin-right:auto}header form{margin:0}
main{max-width:760px;margin:0 auto;padding:24px 16px}main.small{max-width:420px;padding-top:8vh}h1{font-size:24px;margin:0 0 16px}h2{font-size:18px;margin:0 0 10px}
section{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:18px;margin:0 0 16px}a{color:#8bb4ff}p{margin:0 0 12px}.muted,small,footer{color:var(--muted);font-size:14px}
label{display:block;margin:0 0 12px;font-size:14px;color:var(--muted)}input,select{display:block;width:100%;margin-top:4px;padding:11px 12px;font:inherit;color:var(--text);background:var(--panel-2);border:1px solid var(--line-2);border-radius:10px}
button,.btn{display:inline-block;min-height:44px;padding:10px 16px;font:inherit;font-weight:600;color:var(--text);background:var(--panel-2);border:1px solid var(--line-2);border-radius:10px;cursor:pointer;text-decoration:none}
.go{background:#2f6fe4;border-color:#2f6fe4;color:#fff}.link{background:none;border:0;padding:0;color:#8bb4ff;font-weight:400}button:focus-visible,a:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.row{display:flex;flex-wrap:wrap;align-items:center;gap:10px 14px;padding:12px 0;border-top:1px solid var(--line)}.row:first-of-type{border-top:0}.row>div{flex:1;min-width:180px}.row form{margin:0;display:flex;gap:8px}.row select{width:auto;margin:0}
.pill{font-size:13px;font-weight:600;padding:3px 10px;border-radius:99px;background:var(--panel-2);color:var(--muted);white-space:nowrap}.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}
.note{padding:12px 14px;border-radius:10px;border:1px solid var(--line-2);background:var(--panel-2);margin:0 0 16px;overflow-wrap:anywhere}.code{font:700 30px ui-monospace,Menlo,monospace;letter-spacing:.08em}
table{width:100%;border-collapse:collapse;font-size:14px}td,th{text-align:left;padding:7px 8px 7px 0;border-top:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}footer{text-align:center;padding:12px}`;

export function page(title: string, body: Html, o: { user?: { name: string; operator: boolean }; small?: boolean; refresh?: number; home?: string } = {}) {
  const home = o.home ?? "";
  return `<!doctype html>${html`<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${o.refresh && html`<meta http-equiv="refresh" content="${o.refresh}">`}<title>${title} · Bluvu</title><style>${new Html(CSS)}</style></head><body>
${o.user && html`<header><b>Bluvu</b><a href="${home}/">Venues</a>${o.user.operator && html`<a href="${home}/operator">All venues</a>`}<a href="${home}/account">${o.user.name}</a><form method="post" action="${home}/logout"><button class="link">Sign out</button></form></header>`}
<main class="${o.small && "small"}"><h1>${title}</h1>${body}</main><footer>Bluvu Cloud ${VERSION}</footer></body></html>`}`;
}
