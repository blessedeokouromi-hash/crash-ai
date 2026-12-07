/* CRASH AI — site behaviours (no dependencies) */
(function () {
  "use strict";

  /* Mobile navigation */
  var toggle = document.querySelector(".nav-toggle");
  var menu = document.getElementById("mobile-menu");
  if (toggle && menu) {
    toggle.addEventListener("click", function () {
      var open = menu.classList.toggle("open");
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
    });
  }

  /* Mark the active page in both menus */
  var path = location.pathname.split("/").pop() || "index.html";
  document.querySelectorAll("a[data-nav]").forEach(function (a) {
    var target = a.getAttribute("href").split("/").pop() || "index.html";
    if (target === path) a.setAttribute("aria-current", "page");
  });

  /* Footer year */
  document.querySelectorAll("[data-year]").forEach(function (el) {
    el.textContent = String(new Date().getFullYear());
  });

  /* SVG chart renderer — draws clearly-labelled sample data charts */
  function svgEl(name, attrs) {
    var el = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (var k in attrs) el.setAttribute(k, attrs[k]);
    return el;
  }

  function drawBars(host) {
    var values = (host.dataset.values || "").split(",").map(Number);
    var labels = (host.dataset.labels || "").split(",");
    if (!values.length) return;
    var W = 560, H = 240, pad = { t: 14, r: 8, b: 30, l: 40 };
    var max = Math.max.apply(null, values) * 1.15;
    var iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;
    var svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, class: "chart-svg", role: "img", "aria-label": host.getAttribute("aria-label") || "Bar chart of sample data" });

    /* gridlines + y labels */
    for (var g = 0; g <= 4; g++) {
      var y = pad.t + ih - (ih * g) / 4;
      svg.appendChild(svgEl("line", { x1: pad.l, x2: W - pad.r, y1: y, y2: y, stroke: "rgba(148,163,184,0.12)", "stroke-width": 1 }));
      var t = svgEl("text", { x: pad.l - 8, y: y + 4, "text-anchor": "end", class: "axis-label" });
      t.textContent = (max * g) / 4 >= 10 ? Math.round((max * g) / 4) + "%" : ((max * g) / 4).toFixed(1) + "%";
      if ((max * g) / 4 < 10) t.textContent = ((max * g) / 4).toFixed(1) + "%";
      svg.appendChild(t);
    }

    var bw = iw / values.length;
    values.forEach(function (v, i) {
      var h = (v / max) * ih;
      var x = pad.l + i * bw + bw * 0.18;
      var y = pad.t + ih - h;
      var hot = v === Math.max.apply(null, values);
      svg.appendChild(svgEl("rect", {
        x: x, y: y, width: bw * 0.64, height: h, rx: 5,
        fill: hot ? "#10B981" : "rgba(16,185,129,0.45)"
      }));
      var lbl = svgEl("text", { x: x + (bw * 0.64) / 2, y: H - 10, "text-anchor": "middle", class: "axis-label" });
      lbl.textContent = labels[i] || "";
      svg.appendChild(lbl);
    });
    host.appendChild(svg);
  }

  function drawLine(host) {
    var values = (host.dataset.values || "").split(",").map(Number);
    var labels = (host.dataset.labels || "").split(",");
    if (values.length < 2) return;
    var W = 560, H = 240, pad = { t: 14, r: 10, b: 30, l: 40 };
    var max = Math.max.apply(null, values) * 1.15 || 1;
    var iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;
    var svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, class: "chart-svg", role: "img", "aria-label": host.getAttribute("aria-label") || "Line chart of sample data" });

    for (var g = 0; g <= 4; g++) {
      var y = pad.t + ih - (ih * g) / 4;
      svg.appendChild(svgEl("line", { x1: pad.l, x2: W - pad.r, y1: y, y2: y, stroke: "rgba(148,163,184,0.12)", "stroke-width": 1 }));
      var t = svgEl("text", { x: pad.l - 8, y: y + 4, "text-anchor": "end", class: "axis-label" });
      t.textContent = (max * g) / 4 >= 10 ? String(Math.round((max * g) / 4)) + "x" : ((max * g) / 4).toFixed(1) + "x";
      svg.appendChild(t);
    }

    var pts = values.map(function (v, i) {
      var x = pad.l + (iw * i) / (values.length - 1);
      var y = pad.t + ih - (v / max) * ih;
      return [x, y];
    });
    var d = pts.map(function (p, i) { return (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1); }).join(" ");
    var area = d + " L " + pts[pts.length - 1][0].toFixed(1) + " " + (pad.t + ih) + " L " + pts[0][0].toFixed(1) + " " + (pad.t + ih) + " Z";
    svg.appendChild(svgEl("path", { d: area, fill: "rgba(16,185,129,0.10)" }));
    svg.appendChild(svgEl("path", { d: d, fill: "none", stroke: "#10B981", "stroke-width": 2.4, "stroke-linejoin": "round", "stroke-linecap": "round" }));
    pts.forEach(function (p, i) {
      svg.appendChild(svgEl("circle", { cx: p[0], cy: p[1], r: 3, fill: "#10B981" }));
    });
    labels.forEach(function (l, i) {
      if (!l) return;
      var t = svgEl("text", { x: pad.l + (iw * i) / (labels.length - 1), y: H - 10, "text-anchor": "middle", class: "axis-label" });
      t.textContent = l;
      svg.appendChild(t);
    });
    host.appendChild(svg);
  }

  document.querySelectorAll("[data-chart]").forEach(function (host) {
    try {
      if (host.dataset.chart === "bars") drawBars(host);
      if (host.dataset.chart === "line") drawLine(host);
    } catch (err) {
      host.textContent = "Chart could not be rendered.";
    }
  });
})();
