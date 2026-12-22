// Display real controls in the accessibility tree, including when native datalist
// popups aren't exposed by the browser. Never auto-select a partial match.
export function orderPicker(input, labels, id) {
  const panel = document.createElement('div');
  panel.id = id + '-choices';
  input.setAttribute('aria-controls', panel.id);
  const render = () => {
    panel.replaceChildren();
    const query = input.value.trim().toLowerCase();
    if (!query) return;
    const terms = query.split(/\s+/);
    const matches = labels.filter(label => terms.every(term => label.toLowerCase().includes(term)))
      .sort((a,b) => Number(b.toLowerCase().startsWith(query)) - Number(a.toLowerCase().startsWith(query)));
    const status = document.createElement('div');
    status.setAttribute('role', 'status');
    const exact = matches.find(s => s.toLowerCase() === query);
    status.textContent = exact ? 'Selected ' + exact : matches.length ?
      matches.length + ' matches. Choose a result or enter the complete custom name.' :
      'No catalogue match. The entered name will be used as a custom entry.';
    panel.append(status);
    if (exact) return;
    for (const label of matches.slice(0, 8)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', () => {
        input.value = label;
        input.focus();
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      panel.append(button);
    }
  };
  input.addEventListener('input', render);
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' && panel.querySelector('button')) {
      e.preventDefault();
      panel.querySelector('button').focus();
    }
  });
  return panel;
}
