(function () {
  /* nav shadow + back-to-top button */
  var nav = document.getElementById("nav");
  var totop = document.getElementById("totop");
  var footer = document.querySelector("footer");
  function onScroll() {
    var y = window.scrollY || document.documentElement.scrollTop;
    nav.classList.toggle("scrolled", y > 8);
    totop.classList.toggle("show", y > 500);
    /* keep the button above the footer: lift it by however much of the footer is on screen */
    var lift = footer ? Math.max(0, window.innerHeight - footer.getBoundingClientRect().top) : 0;
    totop.style.setProperty("--lift", lift + "px");
  }
  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", onScroll);
  onScroll();
  /* A calm scroll to the top: slower than the browser's own, longer for longer pages, and it
     stops at once if the visitor scrolls or touches the page. */
  var scrolling = 0;
  function stopScrolling() {
    if (scrolling) cancelAnimationFrame(scrolling);
    scrolling = 0;
  }
  function toTop(e) {
    if (e) e.preventDefault();
    stopScrolling();
    var from = window.scrollY || document.documentElement.scrollTop;
    var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce || from < 4) {
      window.scrollTo({ top: 0, behavior: "instant" });
      return;
    }
    var duration = Math.min(2600, Math.max(1100, from * 0.6));
    var start = performance.now();
    function step(now) {
      var t = Math.min(1, (now - start) / duration);
      var eased = 1 - Math.pow(1 - t, 3);
      window.scrollTo({ top: from * (1 - eased), behavior: "instant" });
      scrolling = t < 1 ? requestAnimationFrame(step) : 0;
    }
    scrolling = requestAnimationFrame(step);
  }
  window.addEventListener("wheel", stopScrolling, { passive: true });
  window.addEventListener("touchstart", stopScrolling, { passive: true });
  window.addEventListener("keydown", stopScrolling);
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
})();
