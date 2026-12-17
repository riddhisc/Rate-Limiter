/* Dashboard page: shows a placeholder where a screenshot file has not been added yet.
   Static only: this page makes no network calls of its own and holds no sign-in. */
(function () {
  document.querySelectorAll(".shot").forEach(function (fig) {
    var img = fig.querySelector(".shot-img");
    var empty = fig.querySelector(".shot-empty");
    if (!img || !empty) return;
    var missing = function () {
      img.hidden = true;
      empty.hidden = false;
    };
    var present = function () {
      img.hidden = false;
      empty.hidden = true;
    };
    img.addEventListener("error", missing);
    img.addEventListener("load", present);
    if (img.complete) {
      if (img.naturalWidth === 0) missing();
      else present();
    }
  });
})();
