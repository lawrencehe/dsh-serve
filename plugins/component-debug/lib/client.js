"use strict";
(() => {
  // src/debug-params.ts
  var DEBUG_PARAMS_PATH = "/dsh-serve/debug-params";
  var USER_FIELD = "user_id";
  var optionsOf = (field, catalog) => field.key === USER_FIELD ? catalog.anyUser ? void 0 : catalog.users.map((value) => ({ value })) : field.options?.length ? field.options : void 0;
  var customOf = (inputs, catalog) => Object.entries(inputs).filter(([key]) => !catalog.fields.some((f) => f.key === key)).map(([key, value]) => ({ key, value }));
  function summarize(inputs, catalog) {
    return [
      ...catalog.fields.filter((f) => inputs[f.key]).map((f) => {
        const value = inputs[f.key];
        return (f.label || f.key) + "\uFF1A" + (optionsOf(f, catalog)?.find((o) => o.value === value)?.label || value);
      }),
      ...customOf(inputs, catalog).map((c) => c.key + "\uFF1A" + c.value)
    ].join(" \xB7 ");
  }
  function collect(values, custom, catalog) {
    const out = {};
    for (const field of catalog.fields) if (values[field.key]?.trim()) out[field.key] = values[field.key].trim();
    for (const { key: raw, value } of custom) {
      const key = raw.trim();
      if (!key && !value.trim()) continue;
      if (!/^[A-Za-z][\w.-]{0,63}$/.test(key)) return "\u53C2\u6570\u540D\u8981\u7528\u5B57\u6BCD\u5F00\u5934\uFF0C\u53EA\u542B\u5B57\u6BCD\u3001\u6570\u5B57\u3001\u70B9\u3001\u6A2A\u7EBF\u548C\u4E0B\u5212\u7EBF";
      if (key in out || catalog.fields.some((f) => f.key === key)) return "\u53C2\u6570 " + key + " \u91CD\u590D\u4E86";
      if (value.trim()) out[key] = value.trim();
    }
    return out;
  }
  function reusable(last, catalog) {
    return Object.fromEntries(Object.entries(last).filter(([key, value]) => {
      const field = catalog.fields.find((f) => f.key === key);
      if (!field) return catalog.allowCustom === true;
      const options = optionsOf(field, catalog);
      return !options || options.some((o) => o.value === value);
    }));
  }
  async function readJson(response) {
    if (!response.headers.get("content-type")?.includes("application/json")) return void 0;
    const value = await response.json().catch(() => void 0);
    return typeof value === "object" && value !== null ? value : void 0;
  }
  var LAST_KEY = "dsh-serve:debug-params:last";
  var readLast = () => {
    try {
      const value = JSON.parse(localStorage.getItem(LAST_KEY) ?? "{}");
      return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).filter((e) => typeof e[1] === "string")) : {};
    } catch {
      return {};
    }
  };
  var writeLast = (inputs) => {
    try {
      if (Object.keys(inputs).length) localStorage.setItem(LAST_KEY, JSON.stringify(inputs));
    } catch {
    }
  };
  function createStore(request = (...args) => fetch(...args)) {
    let catalog;
    let loading;
    const entries = /* @__PURE__ */ new Map();
    const listeners = /* @__PURE__ */ new Set();
    const changed = () => {
      for (const listener of listeners) listener();
    };
    return {
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      catalog: () => catalog,
      entry: (id) => entries.get(id),
      loadCatalog() {
        return loading ??= request(DEBUG_PARAMS_PATH).then(async (response) => {
          const body = await readJson(response);
          if (response.ok && body?.enabled === true) {
            catalog = body;
            changed();
          }
        }).catch(() => {
          loading = void 0;
        });
      },
      async load(id) {
        const response = await request(DEBUG_PARAMS_PATH + "?sessionId=" + encodeURIComponent(id)).catch(() => void 0);
        const body = response?.ok ? await readJson(response) : void 0;
        if (body) {
          entries.set(id, body);
          changed();
        }
      },
      /** 成功返回 undefined，失败返回给人看的原因 */
      async save(id, inputs) {
        try {
          const response = await request(DEBUG_PARAMS_PATH, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sessionId: id, inputs })
          });
          const body = await readJson(response);
          if (!response.ok || !body) return typeof body?.message === "string" ? body.message : "\u4FDD\u5B58\u5931\u8D25\uFF08" + response.status + "\uFF09";
          entries.set(id, body);
          writeLast(body.inputs);
          changed();
          return void 0;
        } catch {
          return "\u8FDE\u4E0D\u4E0A dsh\uFF0C\u53C2\u6570\u6CA1\u6709\u4FDD\u5B58";
        }
      }
    };
  }
  function createDebugParams({ createElement: h, useEffect, useState, useSyncExternalStore }) {
    const store = createStore();
    const control = {
      padding: "6px 8px",
      border: "1px solid var(--dsw-alias-border-l2)",
      borderRadius: "6px",
      width: "100%",
      boxSizing: "border-box",
      color: "var(--dsw-alias-label-primary)",
      background: "var(--dsw-alias-bg-base)",
      font: "inherit"
    };
    const button = { padding: "4px 10px", border: "none", borderRadius: "6px", cursor: "pointer", font: "inherit", fontSize: "13px", color: "var(--dsw-alias-label-secondary)", background: "transparent" };
    function useDebug(sessionId, blank) {
      const catalog = useSyncExternalStore(store.subscribe, store.catalog);
      const entry = useSyncExternalStore(store.subscribe, () => store.entry(sessionId));
      useEffect(() => {
        void store.loadCatalog();
      }, []);
      useEffect(() => {
        if (catalog) void store.load(sessionId);
      }, [catalog, sessionId, blank]);
      const waiting = !blank && entry !== void 0 && !entry.locked && Object.keys(entry.inputs).length > 0;
      useEffect(() => {
        if (!waiting) return;
        const timer = setTimeout(() => {
          void store.load(sessionId);
        }, 1e3);
        return () => clearTimeout(timer);
      }, [waiting, entry, sessionId]);
      return { catalog, entry };
    }
    function Form({ sessionId, catalog, initial, maxHeight, close }) {
      const [values, setValues] = useState(initial);
      const [custom, setCustom] = useState(customOf(initial, catalog));
      const last = reusable(readLast(), catalog);
      const empty = !custom.length && !Object.values(values).some(Boolean);
      const modelSees = (key) => !catalog.contextKeys || catalog.contextKeys.includes(key);
      const note = (key) => key.trim() && !modelSees(key.trim()) ? h("span", { style: { fontSize: "12px", color: "var(--dsw-alias-label-secondary)" } }, "\u53EA\u6709\u63D2\u4EF6\u8BFB\u5F97\u5230\uFF0C\u6A21\u578B\u770B\u4E0D\u5230") : null;
      const [error, setError] = useState("");
      const [saving, setSaving] = useState(false);
      const submit = async (inputs) => {
        if (typeof inputs === "string") return setError(inputs);
        setSaving(true);
        const problem = await store.save(sessionId, inputs);
        setSaving(false);
        if (problem) setError(problem);
        else close();
      };
      const set = (key) => (event) => setValues({ ...values, [key]: event.target.value });
      return h(
        "form",
        {
          "data-dsh-serve-debug-form": "",
          "aria-label": "\u8C03\u8BD5\u53C2\u6570",
          onSubmit: (event) => {
            event.preventDefault();
            void submit(collect(values, custom, catalog));
          },
          onKeyDown: (event) => {
            if (event.key === "Escape") close();
          },
          style: {
            position: "absolute",
            right: 0,
            top: "calc(100% + 6px)",
            zIndex: 20,
            width: "300px",
            maxHeight: maxHeight + "px",
            overflowY: "auto",
            boxSizing: "border-box",
            display: "grid",
            gap: "10px",
            padding: "14px 14px 0",
            textAlign: "left",
            borderRadius: "10px",
            border: "1px solid var(--dsw-alias-border-l2)",
            background: "var(--dsw-alias-bg-layer-1)",
            color: "var(--dsw-alias-label-primary)",
            boxShadow: "0 8px 24px rgba(0, 0, 0, .16)",
            fontSize: "13px"
          }
        },
        empty && Object.keys(last).length ? h("button", {
          type: "button",
          "data-dsh-serve-debug-last": "",
          style: { ...button, padding: "6px 8px", textAlign: "left", border: "1px dashed var(--dsw-alias-border-l2)", overflowWrap: "anywhere" },
          onClick: () => {
            setValues(last);
            setCustom(customOf(last, catalog));
          }
        }, "\u586B\u5165\u4E0A\u6B21\u7684\uFF1A" + summarize(last, catalog)) : null,
        ...catalog.fields.map((field) => {
          const options = optionsOf(field, catalog);
          const props = { name: field.key, value: values[field.key] ?? "", onChange: set(field.key), style: control };
          return h(
            "label",
            { key: field.key, style: { display: "grid", gap: "4px" } },
            field.label || field.key,
            options ? h("select", props, h("option", { value: "" }, "\u4E0D\u6307\u5B9A"), ...options.map((o) => h("option", { key: o.value, value: o.value }, o.label || o.value))) : h("input", { ...props, placeholder: "\u4E0D\u6307\u5B9A", autoComplete: "off" }),
            note(field.key)
          );
        }),
        ...custom.map((row, i) => {
          const change = (part) => setCustom(custom.map((r, j) => j === i ? { ...r, ...part } : r));
          return h(
            "div",
            { key: "custom-" + i, "data-dsh-serve-debug-custom": "", style: { display: "grid", gap: "4px" } },
            h(
              "div",
              { style: { display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: "6px" } },
              h("input", { "aria-label": "\u53C2\u6570\u540D", placeholder: "\u53C2\u6570\u540D", value: row.key, autoComplete: "off", style: control, onChange: (e) => change({ key: e.target.value }) }),
              h("input", { "aria-label": "\u53C2\u6570\u503C", placeholder: "\u503C", value: row.value, autoComplete: "off", style: control, onChange: (e) => change({ value: e.target.value }) }),
              h("button", { type: "button", "aria-label": "\u5220\u9664\u53C2\u6570 " + row.key, style: { ...button, padding: "4px 6px" }, onClick: () => setCustom(custom.filter((_, j) => j !== i)) }, "\xD7")
            ),
            note(row.key)
          );
        }),
        catalog.allowCustom ? h("button", { type: "button", "data-dsh-serve-debug-add": "", style: { ...button, justifySelf: "start", padding: "4px 0" }, onClick: () => setCustom([...custom, { key: "", value: "" }]) }, "\uFF0B \u6DFB\u52A0\u53C2\u6570") : null,
        h("div", { role: "alert", hidden: !error, style: { color: "var(--dsw-alias-state-error-primary)" } }, error),
        h(
          "div",
          { style: { position: "sticky", bottom: 0, display: "flex", justifyContent: "flex-end", gap: "6px", padding: "10px 0 14px", background: "var(--dsw-alias-bg-layer-1)" } },
          h("button", { type: "button", disabled: saving, style: button, onClick: () => {
            void submit({});
          } }, "\u6E05\u7A7A"),
          h("button", { type: "submit", disabled: saving, style: { ...button, color: "var(--dsw-alias-label-primary-inverted)", background: "var(--dsw-alias-label-primary)" } }, saving ? "\u4FDD\u5B58\u4E2D\u2026" : "\u4FDD\u5B58")
        )
      );
    }
    function HeroOption({ sessionId }) {
      const { catalog, entry } = useDebug(sessionId, true);
      const [open, setOpen] = useState(false);
      const [maxHeight, setMaxHeight] = useState(0);
      const toggle = (event) => {
        setMaxHeight(Math.max(200, window.innerHeight - event.currentTarget.getBoundingClientRect().bottom - 20));
        setOpen(!open);
      };
      if (!catalog || !entry || entry.locked) return null;
      const count = Object.keys(entry.inputs).length;
      return h(
        "div",
        { style: { position: "relative" } },
        h(
          "button",
          { type: "button", "aria-expanded": open, "data-dsh-serve-debug-open": "", style: button, onClick: toggle },
          "\u8C03\u8BD5\u53C2\u6570" + (count ? "\uFF08" + count + "\uFF09" : "")
        ),
        open ? h(Form, { key: sessionId, sessionId, catalog, initial: entry.inputs, maxHeight, close: () => setOpen(false) }) : null
      );
    }
    function Dock({ sessionId, session }) {
      const { catalog, entry } = useDebug(sessionId, session?.blank === true);
      const text = catalog && entry ? summarize(entry.inputs, catalog) : "";
      if (!text) return null;
      return h(
        "div",
        { "data-dsh-serve-debug-params": entry.locked ? "locked" : "pending", style: { width: "100%", maxWidth: "712px", margin: "0 auto", boxSizing: "border-box", padding: "6px 14px", fontSize: "13px", lineHeight: 1.5, overflowWrap: "anywhere", color: "var(--dsw-alias-label-secondary)" } },
        "\u8C03\u8BD5\u4F1A\u8BDD \xB7 " + text + (entry.locked ? "\uFF08\u5DF2\u751F\u6548\uFF0C\u8981\u6539\u8BF7\u65B0\u5EFA\u4F1A\u8BDD\uFF09" : "\uFF08\u968F\u9996\u6761\u6D88\u606F\u751F\u6548\uFF09")
      );
    }
    return { HeroOption, Dock };
  }

  // src/record.ts
  var RECORD_TYPE = "plugin:dsh-serve/component";

  // src/view.ts
  function summaryOf(record) {
    const head = "\u7EC4\u4EF6\u4E8B\u4EF6 " + record.type + (record.scene ? "\uFF08" + record.scene + "\uFF09" : "");
    if (record.problem) return head + " \xB7 \u4F1A\u88AB\u4E22\u5F03\uFF1A" + record.problem;
    return head + (record.notes?.length ? " \xB7 \u6709 " + record.notes.length + " \u6761\u6CE8\u610F" : "");
  }
  function object(value) {
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  }
  function tipOf(record) {
    const row = object(record);
    const data = object(row?.data);
    if (row?.type !== "tips" || row.problem || typeof data?.text !== "string") return void 0;
    const { stage, text } = data;
    if ((stage === "received" || stage === "understood" || stage === "querying") && text.trim()) {
      return { stage, text: text.trim() };
    }
  }
  function matchTips(event) {
    const data = object(event.data);
    if (typeof data?.turn !== "number") return null;
    if (event.type === "turn/start") return { id: String(data.turn), role: "start" };
    if (event.type === "turn/end" || event.type === RECORD_TYPE && tipOf(data) || event.type === "assistant/message" && isFinalText(data)) {
      return { id: String(data.turn), role: "update" };
    }
    return null;
  }
  function isFinalText(data) {
    const content = object(data.message)?.content;
    if (!Array.isArray(content)) return false;
    const parts = content.map(object);
    return parts.some((part) => part?.type === "text" && typeof part.text === "string" && part.text.trim()) && !parts.some((part) => part?.type === "tool-call");
  }
  function updateTips(state, event) {
    if (state.done) return state;
    if (event.type === "turn/end" || event.type === "assistant/message") return { items: state.items, done: true };
    const item = tipOf(event.data);
    if (!item || state.items.some((previous) => previous.stage === item.stage)) return state;
    return { items: [...state.items, item], done: false };
  }
  function previewOption(data) {
    const option = object(data);
    const xAxis = object(option?.xAxis);
    const yAxis = object(option?.yAxis);
    const horizontal = yAxis?.type === "category";
    const category = horizontal ? yAxis : xAxis;
    const value = horizontal ? xAxis : yAxis;
    const categories = category?.data;
    if (category?.type !== "category" || value?.type !== "value" || !Array.isArray(categories) || categories.length === 0 || !categories.every((item) => typeof item === "string") || !Array.isArray(option?.series) || option.series.length === 0) return void 0;
    const series = [];
    for (const entry of option.series) {
      const item = object(entry);
      if (item?.type !== "line" && item?.type !== "bar" || !Array.isArray(item.data) || item.data.length !== categories.length || !item.data.every((part) => part === null || typeof part === "number" && Number.isFinite(part))) return void 0;
      series.push({
        name: typeof item.name === "string" ? item.name : "",
        type: item.type,
        data: [...item.data],
        connectNulls: false,
        barMaxWidth: 36
      });
    }
    const title = object(option.title)?.text;
    const dimension = {
      type: "category",
      data: [...categories],
      inverse: horizontal && category.inverse === true,
      axisLabel: { color: "currentColor", width: horizontal ? 140 : 90, overflow: "truncate" }
    };
    const measure = {
      type: "value",
      name: typeof value.name === "string" ? value.name : "",
      nameTextStyle: { color: "currentColor" },
      axisLabel: { color: "currentColor" },
      splitLine: { lineStyle: { color: "currentColor", opacity: 0.22 } }
    };
    return {
      animation: false,
      backgroundColor: "transparent",
      title: { text: typeof title === "string" ? title : "", textStyle: { color: "currentColor" } },
      grid: { left: horizontal ? 154 : 58, right: 36, top: 66, bottom: series.length > 1 ? 62 : 40 },
      tooltip: { trigger: "axis", renderMode: "richText", confine: true },
      ...series.length > 1 ? { legend: { type: "scroll", bottom: 0, textStyle: { color: "currentColor" } } } : {},
      xAxis: horizontal ? measure : dimension,
      yAxis: horizontal ? dimension : measure,
      series
    };
  }

  // src/client.ts
  var PACKAGE = "@dsh-serve/dsh-plugin-component-debug";
  var KIND = "dsh-serve-component-debug";
  var TIPS_KIND = "dsh-serve-tips";
  var CONFIG_SLOT = "plugins.bundle.config";
  function localSwitch(key) {
    function stored() {
      try {
        return window.localStorage.getItem(key) === "true";
      } catch {
        return false;
      }
    }
    let enabled = stored();
    const listeners = /* @__PURE__ */ new Set();
    return {
      read: () => enabled,
      subscribe(listener) {
        const sync = (event) => {
          if (event.key !== null && event.key !== key) return;
          enabled = stored();
          listener();
        };
        listeners.add(listener);
        window.addEventListener("storage", sync);
        return () => {
          listeners.delete(listener);
          window.removeEventListener("storage", sync);
        };
      },
      set(value) {
        enabled = value;
        try {
          window.localStorage.setItem(key, String(value));
        } catch {
        }
        for (const listener of listeners) listener();
      }
    };
  }
  var charts = localSwitch("dsh-serve.component-debug.preview-charts");
  var tips = localSwitch("dsh-serve.component-debug.show-tips");
  var definition = {
    kind: KIND,
    target: "chat",
    match: (event) => event.type === RECORD_TYPE && !tipOf(event.data) ? { id: String(event.seq), role: "start" } : null,
    start: (_context, match) => match.event.data,
    update: (context) => context.state,
    buildViewNode(context) {
      const { start } = context;
      if (!start) return null;
      return {
        key: context.key,
        kind: KIND,
        id: context.id,
        target: "chat",
        anchorSeq: start.event.seq,
        // turn：回答结束后不随工具过程一起折叠
        location: start.location,
        visibility: "visible",
        groupTree: "turn",
        data: start.event.data
      };
    }
  };
  var tipsDefinition = {
    kind: TIPS_KIND,
    target: "chat",
    match: matchTips,
    start: () => ({ items: [], done: false }),
    update: ({ state }, match) => updateTips(state, match.event),
    buildViewNode({ key, id, matches, state }) {
      const first = matches.find((match) => match.event.type === RECORD_TYPE);
      return first ? {
        key,
        id,
        kind: TIPS_KIND,
        target: "chat",
        anchorSeq: first.event.seq,
        location: first.location,
        visibility: state.done ? "hidden" : "visible",
        groupTree: "turn",
        data: state.items
      } : null;
    }
  };
  var { __ModuleLoader__: loader } = window;
  loader.load({
    id: PACKAGE,
    factory(require2) {
      const react = require2("react");
      const { createElement: h, useEffect, useRef, useState, useSyncExternalStore } = react;
      const debugParams = createDebugParams(react);
      function PreviewSettings() {
        const chartEnabled = useSyncExternalStore(charts.subscribe, charts.read);
        const tipsEnabled = useSyncExternalStore(tips.subscribe, tips.read);
        return h(
          "section",
          null,
          h("h3", null, "\u672C\u5730\u7EC4\u4EF6\u9884\u89C8"),
          ...[
            ["\u5728\u672C\u5730\u5BF9\u8BDD\u4E2D\u6E32\u67D3\u56FE\u8868", chartEnabled, charts.set],
            ["\u5728\u672C\u5730\u5BF9\u8BDD\u4E2D\u663E\u793A\u8FDB\u5EA6\u63D0\u793A", tipsEnabled, tips.set]
          ].map(([label, checked, set]) => h(
            "label",
            {
              key: label,
              style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "8px", cursor: "pointer" }
            },
            h("input", {
              type: "checkbox",
              role: "switch",
              checked,
              onChange: (event) => set(event.target.checked)
            }),
            label
          )),
          h("p", null, "\u8BBE\u7F6E\u4FDD\u5B58\u5728\u5F53\u524D\u6D4F\u89C8\u5668\u3002\u8FDB\u5EA6\u63D0\u793A\u9010\u884C\u663E\u793A\uFF0C\u6700\u7EC8\u6B63\u6587\u51FA\u73B0\u540E\u6536\u8D77\u3002")
        );
      }
      function ChartPreview({ data }) {
        const ref = useRef(null);
        const [status, setStatus] = useState("loading");
        useEffect(() => {
          const option = previewOption(data);
          const host = ref.current;
          if (!option || !host) {
            setStatus("unsupported");
            return;
          }
          let active = true;
          let dispose;
          setStatus("loading");
          void require2.async("./client.echarts.js").then(({ mountChart }) => {
            if (!active) return;
            dispose = mountChart(host, option);
            setStatus("ready");
          }).catch(() => {
            if (active) setStatus("failed");
          });
          return () => {
            active = false;
            dispose?.();
          };
        }, [data]);
        const message = {
          loading: "\u6B63\u5728\u52A0\u8F7D\u56FE\u8868\u2026",
          ready: "",
          unsupported: "\u8FD9\u6761\u56FE\u8868\u65E0\u6CD5\u9884\u89C8\uFF0C\u53EF\u5C55\u5F00\u7EC4\u4EF6\u4E8B\u4EF6\u67E5\u770B\u539F\u59CB\u6570\u636E\u3002",
          failed: "\u56FE\u8868\u52A0\u8F7D\u5931\u8D25\uFF0C\u53EF\u5C55\u5F00\u7EC4\u4EF6\u4E8B\u4EF6\u67E5\u770B\u539F\u59CB\u6570\u636E\u3002"
        }[status];
        return h(
          "div",
          { style: { margin: "8px 0" } },
          message ? h("p", { role: "status" }, message) : null,
          h("div", {
            ref,
            role: "img",
            "aria-label": "\u672C\u5730\u56FE\u8868\u9884\u89C8",
            "data-dsh-serve-chart": "",
            hidden: status === "unsupported" || status === "failed",
            style: { width: "100%", height: "320px", visibility: status === "ready" ? "visible" : "hidden" }
          })
        );
      }
      function ComponentRow({ node }) {
        const record = node.data;
        const enabled = useSyncExternalStore(charts.subscribe, charts.read);
        const color = record.problem ? "var(--dsw-alias-state-error-primary, #d93026)" : "var(--dsw-alias-label-secondary)";
        const details = h(
          "details",
          { "data-dsh-serve-component": record.type, style: { fontSize: "0.85em", lineHeight: 1.6, margin: "4px 0" } },
          h("summary", { style: { cursor: "pointer", color } }, summaryOf(record)),
          ...(record.notes ?? []).map((note, i) => h("div", { key: i, style: { color: "var(--dsw-alias-label-secondary)" } }, "\u6CE8\u610F\uFF1A" + note)),
          h(
            "pre",
            { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "24em", overflow: "auto", margin: "4px 0" } },
            typeof record.data === "string" ? record.data : JSON.stringify(record.data, null, 2)
          )
        );
        if (!enabled || record.type !== "echarts" || record.problem) return details;
        return h("div", null, h(ChartPreview, { data: record.data }), details);
      }
      function TipsRows({ node }) {
        const enabled = useSyncExternalStore(tips.subscribe, tips.read);
        if (!enabled) return null;
        return h("div", { role: "log", "aria-label": "\u5904\u7406\u8FDB\u5EA6", style: {
          display: "grid",
          gap: "4px",
          margin: "8px 0",
          color: "var(--dsw-alias-label-secondary)",
          fontSize: "0.9em"
        } }, ...node.data.map(({ stage, text }) => h("p", { key: stage, style: { margin: 0 } }, text)));
      }
      return {
        inject: ["slots", "uiConversation"],
        apply(ctx) {
          ctx.uiConversation.events.register(definition);
          ctx.uiConversation.events.register(tipsDefinition);
          ctx.slots.inject("conversation.chat.node", () => ctx.slots.register({ name: "conversation.chat.node", key: KIND }, ComponentRow));
          ctx.slots.inject("conversation.chat.node", () => ctx.slots.register({ name: "conversation.chat.node", key: TIPS_KIND }, TipsRows));
          ctx.slots.inject("conversation.hero.options", () => ctx.slots.register({ name: "conversation.hero.options", id: "dsh-serve-debug-params", order: 100 }, debugParams.HeroOption));
          ctx.slots.inject("conversation.input.dock", () => ctx.slots.register({ name: "conversation.input.dock", id: "dsh-serve-debug-params", order: 100 }, debugParams.Dock));
          ctx.slots.inject(CONFIG_SLOT, () => ctx.slots.register({ name: CONFIG_SLOT, key: PACKAGE }, PreviewSettings));
        }
      };
    }
  });
})();
