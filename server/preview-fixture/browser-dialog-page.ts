export const BROWSER_DIALOG_SESSIONS = [
  'Native dialogs in preview',
  'Native dialogs with site approval',
];
/** The same real native dialogs in the fixture and Chromium regression tests. */
export const BROWSER_DIALOG_PAGE = `<!doctype html>
<html><head><title>Native dialog sample</title><style>button,input{font:inherit;padding:8px;margin:4px}label{display:block;margin:16px 0}a{color:#8cf}</style></head>
<body style="font:20px system-ui;padding:32px;background:#172033;color:white">
<h1>Native dialog sample</h1>
<p id="guarded-state">Guarded action has not run</p>
<button id="confirm">Confirm guarded action</button>
<button id="prompt">Enter prompt text</button><p id="prompt-value">No prompt value</p>
<button id="alert">Show alert</button>
<button id="ordinary">Ordinary button</button><p id="ordinary-state">Ordinary action has not run</p>
<label>Edit before leaving <input id="dirty"></label>
<a id="next" href="/next">Second page</a>
<button id="blocked">Confirm blocked navigation</button>
<button id="blocked-popup">Confirm blocked popup</button>
<script>
document.querySelector('#confirm').onclick = () => {
  if (window.confirm('Run the guarded action?')) document.querySelector('#guarded-state').textContent = 'Guarded action ran';
};
document.querySelector('#prompt').onclick = () => {
  const value = window.prompt('What should the page say?');
  if (value !== null) document.querySelector('#prompt-value').textContent = value;
};
document.querySelector('#alert').onclick = () => window.alert('This is the sample alert.');
document.querySelector('#ordinary').onclick = () => { document.querySelector('#ordinary-state').textContent = 'Ordinary action ran'; };
document.querySelector('#dirty').oninput = () => { window.onbeforeunload = e => { e.preventDefault(); e.returnValue = ''; }; };
document.querySelector('#blocked').onclick = () => {
  if (window.confirm('Open the blocked address?')) location.href = 'http://127.0.0.1:1/blocked';
};
document.querySelector('#blocked-popup').onclick = () => {
  if (window.confirm('Open the blocked popup?')) window.open('http://127.0.0.1:1/popup');
};
</script></body></html>`;
export const BROWSER_DIALOG_SECOND_PAGE = '<!doctype html><h1>Second page</h1>';
