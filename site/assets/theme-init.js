(function () {
  var t = null;
  try {
    t = localStorage.getItem("gk-theme");
  } catch {
      /* storage is blocked: carry on without it */
    }
  if (t !== "light" && t !== "dark") {
    t =
      window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  }
  document.documentElement.setAttribute("data-theme", t);
  document.documentElement.classList.add("js");
})();
