"use strict";
function documentsPage({configured, connected, folders}) {
  const labels = {payslips: "Payslips", pension_invoices: "Pension invoices"};
  const options = Object.keys(labels).filter(key => folders[key])
    .map(key => `<option value="${key}">${labels[key]}</option>`).join("");
  const setup = `<details ${configured && options ? "" : "open"}><summary>OneDrive setup</summary>
    <p>In the add-on configuration, enter the Microsoft application ID in <code>onedrive_client_id</code>.
    See the Documentation tab for registration steps. Set these folder paths relative to My files, then restart.</p>
    ${Object.keys(labels).map(key => `<p><strong>${labels[key]}</strong> · <code>onedrive_${key}</code><br>${esc(folders[key] || "No folder set")}</p>`).join("")}
    <p>Microsoft grants read access to your files. This app lists only the configured folders and their subfolders.
    Everyone with tracker access can see those filenames.</p></details>`;
  return heading("Documents", "Payslips and pension invoices stored in OneDrive.") +
    `<section class="panel" id="document-panel">
      <div class="section-row"><h2>OneDrive · ${connected ? "Connected" : "Not connected"}</h2>
      <div class="actions">${configured && options ? `<button id="drive-start">${connected ? "Reconnect" : "Connect OneDrive"}</button>` : ""}
      ${connected ? '<button id="drive-disconnect">Disconnect</button>' : ""}</div></div>
      <div id="drive-login"></div><p role="alert" id="drive-error"></p>${setup}</section>` +
    (connected && options ? `<section class="panel"><div class="grid-two">
      <label>Document type<select id="drive-kind">${options}</select></label>
      <label>Search filenames<input type="search" id="drive-search" placeholder="Name or date in filename"></label>
      </div><p><button id="drive-refresh">Refresh</button> <span aria-live="polite" id="drive-count"></span></p>
      <div class="table-wrap" id="drive-results"></div></section>` : "");
}

function bindDocuments() {
  const panel = $("#document-panel"), login = $("#drive-login"), notice = $("#drive-error");
  panel.onclick = async event => {
    const button = event.target.closest("button");
    if (!button) return;
    notice.textContent = "";
    button.disabled = true;
    try {
      const operation = button.id.slice(6);
      const result = await api("documents/" + operation, {});
      if (!panel.isConnected) return;
      if (operation === "start") {
        login.innerHTML = `<p>Enter <strong>${esc(result.code)}</strong> at
          <a href="https://microsoft.com/devicelogin" target="_blank" rel="noopener noreferrer">Microsoft sign-in</a>.
          Return here after approving access.</p><button id="drive-finish">Check sign-in</button>`;
      } else await route();
    } catch (e) { notice.textContent = e.message; }
    finally { button.disabled = false; }
  };
  const kind = $("#drive-kind"), search = $("#drive-search"), refresh = $("#drive-refresh");
  if (!kind) return;
  const count = $("#drive-count"), results = $("#drive-results");
  let files = [];
  function render() {
    const matches = files.filter(f => f.name.toLowerCase().includes(search.value.trim().toLowerCase()));
    count.textContent = matches.length + " of " + files.length + " files";
    results.innerHTML = matches.length ? `<table><thead><tr><th>Open in OneDrive</th><th>Last modified</th></tr></thead>
      <tbody>${matches.map(f => `<tr><td><a href="${esc(f.url)}" target="_blank" rel="noopener noreferrer">${esc(f.name)}</a></td>
      <td>${new Date(f.modified).toLocaleDateString("en-GB")}</td></tr>`).join("")}</tbody></table>` :
      files.length ? "No filenames match your search." : "No files found in this folder.";
  }
  async function reload() {
    kind.disabled = refresh.disabled = search.disabled = true;
    results.textContent = "";
    count.textContent = "Reading OneDrive…";
    try {
      files = await api("documents/list", {category: kind.value});
      render();
      search.disabled = false;
    } catch (e) { count.textContent = e.message; }
    finally { kind.disabled = refresh.disabled = false; }
  }
  kind.onchange = () => { search.value = ""; reload(); };
  refresh.onclick = reload;
  search.oninput = render;
  reload();
}
