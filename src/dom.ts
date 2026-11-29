export const stage = document.querySelector<HTMLDivElement>("#stage")!;
const toastEl = document.querySelector<HTMLDivElement>("#toast")!;

export { isHexColor } from "./validators.ts";

export function esc(value: unknown): string {
  const div = document.createElement("div");
  div.textContent = value == null ? "" : String(value);
  // innerHTML only escapes &, <, > for a text node — it does not escape
  // quotes, since those aren't special outside an attribute-value context.
  // Every call site here interpolates this into a double-quoted HTML
  // attribute as well as element content, so escape quotes too or a value
  // containing `"` could break out of the attribute.
  return div.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

let toastTimer: ReturnType<typeof setTimeout>;
export function showToast(message: string): void {
  toastEl.textContent = message;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2200);
}

export function formatReceivedAt(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function confirmRemoval(options: {
  title: string;
  name: string;
  detail: string;
  cancel: string;
  confirm: string;
}): Promise<boolean> {
  if (document.querySelector(".card-removal-dialog[open]")) return Promise.resolve(false);
  const dialog = document.createElement("dialog");
  if (typeof dialog.showModal !== "function") {
    return Promise.resolve(window.confirm([options.title, options.name, options.detail].filter(Boolean).join("\n")));
  }
  dialog.className = "card-removal-dialog";
  dialog.setAttribute("aria-labelledby", "card-removal-title");
  if (options.name || options.detail) dialog.setAttribute("aria-describedby", "card-removal-info");
  dialog.innerHTML = `
    <form method="dialog">
      <h2 id="card-removal-title">${esc(options.title)}</h2>
      <div id="card-removal-info">
        ${options.name ? `<p class="card-removal-name">${esc(options.name)}</p>` : ""}
        ${options.detail ? `<p>${esc(options.detail)}</p>` : ""}
      </div>
      <div class="btn-row">
        <button type="submit" class="btn btn-secondary" value="cancel" autofocus>${esc(options.cancel)}</button>
        <button type="submit" class="btn card-removal-confirm" value="remove">${esc(options.confirm)}</button>
      </div>
    </form>
  `;
  document.body.appendChild(dialog);
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      const confirmed = dialog.returnValue === "remove";
      dialog.remove();
      resolve(confirmed);
    }, { once: true });
    dialog.showModal();
  });
}
