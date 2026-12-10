(function () {
  try {
    var saved = localStorage.getItem("tuantuan-theme") || localStorage.getItem("careerloop-theme");
    var theme = saved === "dark" ? "dark" : "light";
    var root = document.documentElement;
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
  } catch (e) {
    /* 浏览器禁用存储时回退默认主题。 */
  }
})();
