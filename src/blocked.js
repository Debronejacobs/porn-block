// blocked.js — logic for the block page (external file: extension CSP forbids inline scripts)

const goBackBtn = document.getElementById("goBackBtn");
const closeTabBtn = document.getElementById("closeTabBtn");

goBackBtn.addEventListener("click", () => {
  // If there is history within this tab, go back; otherwise go home.
  if (history.length > 1) {
    history.back();
  } else {
    window.location.href = "https://www.google.com";
  }
});

closeTabBtn.addEventListener("click", () => {
  window.close();
});