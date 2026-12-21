"use strict";
(() => {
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
      const { createElement: h, useEffect, useRef, useState, useSyncExternalStore } = require2("react");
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
          ctx.slots.inject(CONFIG_SLOT, () => ctx.slots.register({ name: CONFIG_SLOT, key: PACKAGE }, PreviewSettings));
        }
      };
    }
  });
})();
