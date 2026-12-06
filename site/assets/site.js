(function () {
  /* nav shadow + back-to-top button */
  var nav = document.getElementById("nav");
  var totop = document.getElementById("totop");
  function onScroll() {
    var y = window.scrollY || document.documentElement.scrollTop;
    nav.classList.toggle("scrolled", y > 8);
    totop.classList.toggle("show", y > 500);
  }
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();
  function toTop(e) {
    if (e) e.preventDefault();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  var themeBtn = document.getElementById("themeBtn");
  themeBtn.addEventListener("click", function () {
    var next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem("gk-theme", next);
    } catch {
      /* storage is blocked: carry on without it */
    }
  });
  totop.addEventListener("click", toTop);
  document.getElementById("toTopLink").addEventListener("click", toTop);

  /* reveal sections as they scroll into view */
  var items = document.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window) {
    var io = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (en) {
          if (en.isIntersecting) {
            en.target.classList.add("in");
            io.unobserve(en.target);
          }
        });
      },
      { threshold: 0.08 },
    );
    items.forEach(function (el) {
      io.observe(el);
    });
  } else {
    items.forEach(function (el) {
      el.classList.add("in");
    });
  }

  /* mobile menu */
  var menuBtn = document.getElementById("menuBtn");
  if (menuBtn) {
    menuBtn.addEventListener("click", function () {
      var open = nav.classList.toggle("open");
      menuBtn.setAttribute("aria-expanded", open ? "true" : "false");
    });
    document.addEventListener("click", function (e) {
      if (!nav.contains(e.target)) {
        nav.classList.remove("open");
        menuBtn.setAttribute("aria-expanded", "false");
      }
    });
  }

  /* wake the free-tier API in the background, so the live demo and API docs open fast */
  var API_BASE = "https://gatekeeper-api-f0xw.onrender.com";
  function setApi(state, text) {
    var pill = document.getElementById("apiStatus");
    if (!pill) return;
    pill.setAttribute("data-state", state);
    var label = document.getElementById("apiStatusText");
    if (label) label.textContent = text;
  }
  function wakeApi() {
    var last = 0;
    try {
      last = Number(sessionStorage.getItem("gk-wake")) || 0;
    } catch {
      /* storage is blocked: carry on without it */
    }
    if (Date.now() - last < 8 * 60 * 1000) {
      setApi("up", "Live");
      return;
    }
    setApi("waking", "Waking the free server, this can take about a minute");
    var ctrl = new AbortController();
    var timer = setTimeout(function () {
      ctrl.abort();
    }, 100000);
    fetch(API_BASE + "/healthz", { mode: "no-cors", cache: "no-store", signal: ctrl.signal })
      .then(function () {
        try {
          sessionStorage.setItem("gk-wake", String(Date.now()));
        } catch {
          /* storage is blocked: carry on without it */
        }
        setApi("up", "Live");
      })
      .catch(function () {
        setApi("down", "The free server is not answering right now. Try again in a minute");
      })
      .then(function () {
        clearTimeout(timer);
      });
  }
  wakeApi();
})();
