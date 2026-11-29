import assert from "node:assert/strict";
import test from "node:test";

class TestDialog extends EventTarget {
  className = "";
  innerHTML = "";
  returnValue = "";
  open = false;
  removed = false;
  attributes = new Map<string, string>();

  setAttribute(key: string, value: string): void {
    this.attributes.set(key, value);
  }
  showModal(): void {
    this.open = true;
  }
  close(value: string): void {
    this.returnValue = value;
    this.open = false;
    this.dispatchEvent(new Event("close"));
  }
  remove(): void {
    this.removed = true;
  }
}

test("card removal uses an explicit confirmation and defaults focus to Cancel", async (t) => {
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  let activeDialog: TestDialog | undefined;
  const document = {
    body: { appendChild: (dialog: TestDialog) => { activeDialog = dialog; } },
    querySelector: (selector: string) => selector === ".card-removal-dialog[open]" && activeDialog?.open
      ? activeDialog : null,
    createElement: (tag: string) => {
      if (tag === "dialog") return new TestDialog();
      return {
        textContent: "",
        get innerHTML() {
          return this.textContent.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
        },
      };
    },
  };
  Object.defineProperty(globalThis, "document", { configurable: true, value: document });
  t.after(() => {
    if (oldDocument) Object.defineProperty(globalThis, "document", oldDocument);
    else Reflect.deleteProperty(globalThis, "document");
  });

  const { confirmRemoval } = await import("../src/dom.ts");
  const options = {
    title: "Delete this card",
    name: "<Ada> · Studio",
    detail: "",
    cancel: "Cancel",
    confirm: "Delete",
  };
  for (const [returnValue, expected] of [["cancel", false], ["", false], ["remove", true]] as const) {
    const pending = confirmRemoval(options);
    assert.ok(activeDialog?.open);
    assert.equal(await confirmRemoval(options), false);
    assert.match(activeDialog.innerHTML, /value="cancel" autofocus/);
    assert.match(activeDialog.innerHTML, /&lt;Ada&gt; · Studio/);
    assert.equal(activeDialog.attributes.get("aria-labelledby"), "card-removal-title");
    activeDialog.close(returnValue);
    assert.equal(await pending, expected);
    assert.equal(activeDialog.removed, true);
  }
});
