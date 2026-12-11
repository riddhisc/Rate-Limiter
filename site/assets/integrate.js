(function () {
  /* copy buttons */
  document.querySelectorAll(".term .copy").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var code = btn.closest(".term").querySelector("pre");
      var text = code ? code.textContent : "";
      var done = function (label) {
        btn.textContent = label;
        setTimeout(function () {
          btn.textContent = "Copy";
        }, 1600);
      };
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(
          function () {
            done("Copied");
          },
          function () {
            done("Select and copy");
          },
        );
      } else {
        var range = document.createRange();
        range.selectNodeContents(code);
        var sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        done("Select and copy");
      }
    });
  });

  /* tabs: without this script every panel is simply shown one after another */
  var tabs = document.querySelectorAll("#codeTabs .tab");
  var panels = document.querySelectorAll("[data-panel]");
  function show(name) {
    tabs.forEach(function (t) {
      var on = t.getAttribute("data-p") === name;
      t.classList.toggle("on", on);
      t.setAttribute("aria-selected", on ? "true" : "false");
    });
    panels.forEach(function (p) {
      p.hidden = p.getAttribute("data-panel") !== name;
    });
  }
  tabs.forEach(function (t) {
    t.addEventListener("click", function () {
      show(t.getAttribute("data-p"));
    });
  });
  if (tabs.length > 0) show("express");
})();
