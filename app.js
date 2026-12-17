(function () {
  "use strict";

  var base = (window.ACTIVEX_DOWNLOAD_URL || "").replace(/\/+$/, "");
  var form = document.getElementById("unlock-form");
  var input = document.getElementById("code");
  var status = document.getElementById("unlock-status");
  var buttons = document.querySelectorAll("[data-slug]");
  var code = "";

  function setStatus(text, isError) {
    status.textContent = text;
    status.className = isError ? "status error" : "status";
  }

  function formatSize(bytes) {
    if (!bytes) return "";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  function download(slug) {
    // A real form POST lets the browser stream and save the file itself.
    // The code goes in the request body, never in the URL.
    var f = document.createElement("form");
    f.method = "POST";
    f.action = base + "/download";
    [["code", code], ["slug", slug]].forEach(function (pair) {
      var field = document.createElement("input");
      field.type = "hidden";
      field.name = pair[0];
      field.value = pair[1];
      f.appendChild(field);
    });
    document.body.appendChild(f);
    f.submit();
    document.body.removeChild(f);
  }

  if (!base) {
    setStatus("Downloads are not set up yet.", true);
    input.disabled = true;
    form.querySelector("button").disabled = true;
    return;
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    var attempt = input.value.trim();
    if (!attempt) return;
    setStatus("Checking…", false);

    fetch(base + "/api/releases", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: attempt })
    })
      .then(function (res) {
        return res.json().then(function (body) {
          return { ok: res.ok, body: body };
        });
      })
      .then(function (result) {
        if (!result.ok) {
          setStatus(result.body.error || "Could not unlock.", true);
          return;
        }
        code = attempt;
        input.value = "";
        var available = {};
        result.body.apps.forEach(function (app) {
          available[app.slug] = app;
        });
        buttons.forEach(function (button) {
          var app = available[button.dataset.slug];
          var meta = document.getElementById("meta-" + button.dataset.slug);
          if (app) {
            button.disabled = false;
            button.textContent = "Download";
            meta.textContent = "v" + app.version + (app.size ? " · " + formatSize(app.size) : "");
          } else {
            meta.textContent = "No build published yet";
          }
        });
        setStatus("Unlocked. Choose an app to download.", false);
      })
      .catch(function () {
        setStatus("Could not reach the download service.", true);
      });
  });

  buttons.forEach(function (button) {
    button.addEventListener("click", function () {
      if (code) download(button.dataset.slug);
    });
  });
})();
