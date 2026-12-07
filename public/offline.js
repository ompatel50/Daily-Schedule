/*
 * Offline grocery list. Reads the snapshot the app keeps in localStorage
 * (src/lib/grocery-offline.ts owns the format; keep the two in step) and
 * queues check-offs in the same outbox the app flushes when it is online.
 */
(function () {
  "use strict";
  var CACHE_KEY = "pos:grocery-cache:v1";
  var OUTBOX_KEY = "pos:grocery-outbox:v1";

  function read(key, fallback) {
    try {
      var raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }
  function write(key, value) {
    try { window.localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* storage full or blocked */ }
  }

  function el(tag, attrs, text) {
    var node = document.createElement(tag);
    if (attrs) for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) node.setAttribute(k, attrs[k]);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function render() {
    var cache = read(CACHE_KEY, { lists: [] });
    var outbox = read(OUTBOX_KEY, []);
    var root = document.getElementById("lists");
    root.textContent = "";
    var lists = Array.isArray(cache.lists) ? cache.lists : [];
    document.getElementById("empty").hidden = lists.length > 0;

    lists.forEach(function (list) {
      var card = el("article", { class: "card" });
      card.appendChild(el("h2", null, list.name));
      var groups = {};
      var order = [];
      (list.items || []).forEach(function (item) {
        if (item.haveIt) return;
        var key = item.categoryLabel || "Other";
        if (!groups[key]) { groups[key] = []; order.push(key); }
        groups[key].push(item);
      });
      order.forEach(function (category) {
        card.appendChild(el("p", { class: "cat" }, category));
        var ul = el("ul");
        groups[category].forEach(function (item) {
          var li = el("li");
          var label = el("label", { class: "row" + (item.checked ? " done" : "") });
          var box = el("input", { type: "checkbox", "aria-label": "Got " + item.name });
          box.checked = Boolean(item.checked);
          box.addEventListener("change", function () {
            item.checked = box.checked;
            item.updatedAt = new Date().toISOString();
            write(CACHE_KEY, cache);
            outbox.push({ listId: list.id, itemId: item.id, field: "checked", value: box.checked, at: item.updatedAt });
            write(OUTBOX_KEY, outbox);
            render();
          });
          label.appendChild(box);
          label.appendChild(el("span", { class: "name" }, item.name));
          if (item.quantityLabel) label.appendChild(el("span", { class: "qty" }, item.quantityLabel));
          li.appendChild(label);
          ul.appendChild(li);
        });
        card.appendChild(ul);
      });
      var pending = outbox.filter(function (op) { return op.listId === list.id; }).length;
      if (pending > 0) card.appendChild(el("p", { class: "pending" }, pending + " change" + (pending === 1 ? "" : "s") + " will sync when you're back online."));
      root.appendChild(card);
    });
  }

  document.getElementById("retry").addEventListener("click", function () { window.location.reload(); });
  window.addEventListener("online", function () { window.location.reload(); });
  render();
})();
