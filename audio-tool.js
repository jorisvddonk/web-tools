/* Shared UI for the Godot mp3str and sample players. */
(function () {
  "use strict";

  var kind = document.body.getAttribute("data-audio-kind");
  var CONFIG = {
    mp3str: { accept: ".mp3str,.mp3", parse: GodotAudio.parseMp3str },
    sample: { accept: ".sample,.wav", parse: GodotAudio.parseSample },
    oggvorbisstr: { accept: ".oggvorbisstr,.ogg", parse: GodotAudio.parseOggVorbis }
  }[kind];
  if (!CONFIG) return;

  var dropZone = document.getElementById("dropZone");
  var fileInput = document.getElementById("fileInput");
  var filesEl = document.getElementById("files");
  var fileCountBadge = document.getElementById("fileCountBadge");
  var clearAllBtn = document.getElementById("clearAllBtn");
  var fileTemplate = document.getElementById("audioTemplate");

  fileInput.accept = CONFIG.accept;
  fileInput.multiple = true;

  var files = [];
  var nextId = 0;

  function setFileStatus(f, state, label) {
    f.elements.fileStatus.className = "badge fileStatus " + state;
    f.elements.fileStatus.textContent = label;
  }

  function updateCount() {
    var count = files.length;
    fileCountBadge.className = "badge" + (count ? "" : " muted");
    fileCountBadge.textContent = count ? count + (count === 1 ? " file" : " files") : "no files";
    clearAllBtn.disabled = count === 0;
  }

  function baseName(name) {
    return (name || "audio").replace(/\.[^.]+$/, "") || "audio";
  }

  function addMetaRow(f, label, value) {
    var tr = document.createElement("tr");
    var th = document.createElement("th");
    th.textContent = label;
    var td = document.createElement("td");
    td.textContent = value;
    tr.appendChild(th);
    tr.appendChild(td);
    f.elements.metaBody.appendChild(tr);
    return td;
  }

  function createCard(file) {
    var fragment = fileTemplate.content.cloneNode(true);
    var card = fragment.querySelector(".audioCard");
    var elements = {
      card: card,
      fileName: card.querySelector(".fileName"),
      fileStatus: card.querySelector(".fileStatus"),
      fileSummary: card.querySelector(".fileSummary"),
      fileWarning: card.querySelector(".fileWarning"),
      fileError: card.querySelector(".fileError"),
      audioBody: card.querySelector(".audioBody"),
      player: card.querySelector(".player"),
      metaBody: card.querySelector(".metaBody"),
      downloadBtn: card.querySelector(".downloadBtn"),
      downloadRawBtn: card.querySelector(".downloadRawBtn"),
      copyBtn: card.querySelector(".copyBtn"),
      removeBtn: card.querySelector(".removeBtn"),
      durationValue: null
    };

    var f = {
      id: ++nextId,
      file: file,
      fileName: file.name || "audio",
      fileSize: file.size,
      bytes: null,
      parsed: null,
      playerUrl: null,
      loadToken: 0,
      removed: false,
      elements: elements
    };

    elements.fileName.textContent = f.fileName;
    elements.fileSummary.textContent = Toolkit.formatBytes(f.fileSize);
    elements.removeBtn.addEventListener("click", function () {
      removeFile(f);
    });
    elements.downloadBtn.addEventListener("click", function () {
      downloadPlayable(f);
    });
    elements.downloadRawBtn.addEventListener("click", function () {
      downloadRaw(f);
    });
    elements.copyBtn.addEventListener("click", function () {
      copyMetadata(f);
    });
    elements.player.addEventListener("loadedmetadata", function () {
      if (f.removed || !f.elements.durationValue) return;
      var duration = elements.player.duration;
      if (isFinite(duration)) {
        f.elements.durationValue.textContent = GodotAudio.formatDuration(duration);
      }
    });
    elements.player.addEventListener("error", function () {
      if (f.removed || !elements.player.getAttribute("src")) return;
      setFileStatus(f, "warn", "playback error");
      var current = f.elements.fileWarning.textContent;
      f.elements.fileWarning.textContent = (current ? current + " " : "") +
        "The browser could not play this stream.";
    });
    elements.player.addEventListener("play", function () {
      files.forEach(function (other) {
        if (other !== f && !other.elements.player.paused) other.elements.player.pause();
      });
    });

    return f;
  }

  function addFile(file) {
    if (!file) return;
    var f = createCard(file);
    files.push(f);
    filesEl.insertBefore(f.elements.card, filesEl.firstChild);
    updateCount();
    readFile(f);
  }

  function addFiles(list) {
    var incoming = Array.prototype.slice.call(list || []);
    for (var i = incoming.length - 1; i >= 0; i--) addFile(incoming[i]);
  }

  function removeFile(f) {
    if (f.removed) return;
    f.removed = true;
    f.elements.player.pause();
    f.elements.player.removeAttribute("src");
    f.elements.player.load();
    if (f.playerUrl) {
      URL.revokeObjectURL(f.playerUrl);
      f.playerUrl = null;
    }
    f.elements.card.remove();
    files = files.filter(function (item) {
      return item !== f;
    });
    updateCount();
  }

  function clearAllFiles() {
    files.slice().forEach(removeFile);
  }

  async function readFile(f) {
    var token = ++f.loadToken;
    setFileStatus(f, "muted", "reading\u2026");
    f.elements.fileWarning.textContent = "";
    f.elements.fileError.textContent = "";
    f.elements.audioBody.classList.add("hidden");
    f.elements.downloadBtn.disabled = true;
    f.elements.downloadRawBtn.disabled = true;
    f.elements.downloadRawBtn.classList.add("hidden");
    f.elements.copyBtn.disabled = true;

    try {
      var buffer = await f.file.arrayBuffer();
      if (f.removed || token !== f.loadToken) return;
      var bytes = new Uint8Array(buffer);

      // Let the reading status paint before potentially expensive QOA/IMA work.
      setFileStatus(f, "muted", "decoding\u2026");
      await new Promise(function (resolve) { setTimeout(resolve, 0); });
      if (f.removed || token !== f.loadToken) return;

      var parsed = CONFIG.parse(bytes);
      if (f.removed || token !== f.loadToken) return;

      f.bytes = bytes;
      f.fileSize = bytes.length;
      f.parsed = parsed;
      f.elements.fileSummary.textContent = parsed.summary;
      f.elements.fileWarning.textContent = parsed.warning || "";
      renderMetadata(f);

      var blob = new Blob([parsed.playable.bytes], { type: parsed.playable.mime });
      f.playerUrl = URL.createObjectURL(blob);
      f.elements.player.src = f.playerUrl;
      f.elements.player.load();

      f.elements.downloadBtn.textContent = "Download " + parsed.playable.label;
      f.elements.downloadBtn.disabled = false;
      if (parsed.raw) {
        f.elements.downloadRawBtn.textContent = "Download " + parsed.raw.label;
        f.elements.downloadRawBtn.disabled = false;
        f.elements.downloadRawBtn.classList.remove("hidden");
      }
      f.elements.copyBtn.disabled = false;
      f.elements.audioBody.classList.remove("hidden");
      setFileStatus(f, "ok", "ready");
    } catch (e) {
      if (f.removed || token !== f.loadToken) return;
      showFileError(f, e && e.message ? e.message : String(e));
    }
  }

  function showFileError(f, message) {
    f.parsed = null;
    f.elements.fileError.textContent = message;
    f.elements.fileWarning.textContent = "";
    f.elements.fileSummary.textContent = Toolkit.formatBytes(f.fileSize);
    f.elements.metaBody.innerHTML = "";
    f.elements.audioBody.classList.add("hidden");
    f.elements.downloadBtn.disabled = true;
    f.elements.downloadRawBtn.disabled = true;
    f.elements.downloadRawBtn.classList.add("hidden");
    f.elements.copyBtn.disabled = true;
    setFileStatus(f, "bad", "error");
  }

  function renderMetadata(f) {
    f.elements.metaBody.innerHTML = "";
    addMetaRow(f, "File", f.fileName + " (" + Toolkit.formatBytes(f.fileSize) + ")");
    f.parsed.fields.forEach(function (field) {
      addMetaRow(f, field[0], field[1]);
    });
    f.elements.durationValue = addMetaRow(f, "Duration", "\u2014");
  }

  function downloadPlayable(f) {
    if (!f.parsed) return;
    var playable = f.parsed.playable;
    var blob = new Blob([playable.bytes], { type: playable.mime });
    Toolkit.download(blob, baseName(f.fileName) + "." + playable.extension);
  }

  function downloadRaw(f) {
    if (!f.parsed || !f.parsed.raw) return;
    var raw = f.parsed.raw;
    var blob = new Blob([raw.bytes], { type: "application/octet-stream" });
    Toolkit.download(blob, baseName(f.fileName) + "-raw." + raw.extension);
  }

  function copyMetadata(f) {
    if (!f.parsed) return;
    var fields = {};
    f.parsed.fields.forEach(function (field) {
      fields[field[0]] = field[1];
    });
    var payload = {
      file: f.fileName,
      bytes: f.fileSize,
      resourceType: f.parsed.resourceType,
      summary: f.parsed.summary,
      fields: fields,
      duration: f.elements.durationValue ? f.elements.durationValue.textContent : null,
      playable: {
        label: f.parsed.playable.label,
        mime: f.parsed.playable.mime,
        extension: f.parsed.playable.extension,
        bytes: f.parsed.playable.bytes.length
      },
      raw: f.parsed.raw ? {
        label: f.parsed.raw.label,
        extension: f.parsed.raw.extension,
        bytes: f.parsed.raw.bytes.length
      } : null
    };
    Toolkit.copyText(JSON.stringify(payload, null, 2)).then(function () {
      Toolkit.flash(f.elements.copyBtn, "Copied!");
    });
  }

  function setDragging(active) {
    dropZone.classList.toggle("dragging", active);
  }

  dropZone.addEventListener("click", function () {
    fileInput.click();
  });
  dropZone.addEventListener("keydown", function (event) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      fileInput.click();
    }
  });
  ["dragenter", "dragover"].forEach(function (name) {
    dropZone.addEventListener(name, function (event) {
      event.preventDefault();
      setDragging(true);
    });
  });
  ["dragleave", "drop"].forEach(function (name) {
    dropZone.addEventListener(name, function (event) {
      event.preventDefault();
      setDragging(false);
    });
  });
  dropZone.addEventListener("drop", function (event) {
    addFiles(event.dataTransfer && event.dataTransfer.files);
  });
  fileInput.addEventListener("change", function () {
    addFiles(fileInput.files);
    fileInput.value = "";
  });
  clearAllBtn.addEventListener("click", clearAllFiles);

  updateCount();
})();
