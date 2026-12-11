const clock = document.querySelector('#live-time');
const date = document.querySelector('#live-date');

if (clock && date) {
    const timeFormat = new Intl.DateTimeFormat(undefined, {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', numberingSystem: 'latn',
    });
    const dateFormat = new Intl.DateTimeFormat(undefined, {
        weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
    });
    const localDateFormat = new Intl.DateTimeFormat('sv-SE', {
        year: 'numeric', month: '2-digit', day: '2-digit',
    });
    const localTimeFormat = new Intl.DateTimeFormat('sv-SE', {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });

    function updateClock() {
        const now = new Date();
        clock.textContent = timeFormat.format(now);
        clock.dateTime = localTimeFormat.format(now);
        date.textContent = dateFormat.format(now);
        date.dateTime = localDateFormat.format(now);
    }

    updateClock();
    setInterval(updateClock, 1000);
}

for (const option of document.querySelectorAll('[data-content-option]')) {
    const checkbox = option.querySelector('input[type="checkbox"]');
    const amount = option.querySelector('input[inputmode="decimal"]');
    const unit = option.querySelector('select');

    function syncAmount() {
        amount.disabled = !checkbox.checked;
        unit.disabled = !checkbox.checked;
        amount.required = checkbox.checked;
    }

    checkbox.addEventListener('change', syncAmount);
    syncAmount();
}

for (const group of document.querySelectorAll('[data-content-required]')) {
    const choices = Array.from(group.querySelectorAll('input[type="checkbox"]'));
    if (!choices.length) continue;

    function validateSelection() {
        choices[0].setCustomValidity(
            choices.some((choice) => choice.checked) ? '' : 'Select at least one content type.',
        );
    }

    group.addEventListener('change', validateSelection);
    validateSelection();
}

let activeChart = null;

for (const chart of document.querySelectorAll('[data-chart-interaction]')) {
    const trigger = chart.querySelector('.chart-trigger');
    const popover = chart.querySelector('.chart-popover');
    let hovering = false;
    let pinned = false;

    function close() {
        pinned = false;
        popover.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
        activeChart = null;
    }

    function position() {
        const anchor = trigger.getBoundingClientRect();
        const gutter = 8;
        const below = window.innerHeight - anchor.bottom - gutter;
        const above = anchor.top - gutter;
        const width = popover.offsetWidth;
        popover.style.maxHeight = '';
        const placeBelow = popover.offsetHeight <= below || below >= above;
        popover.style.maxHeight = `${Math.max(1, placeBelow ? below : above)}px`;
        popover.style.left = `${Math.max(gutter, Math.min(anchor.right - width, window.innerWidth - width - gutter))}px`;
        popover.style.top = `${placeBelow ? anchor.bottom : anchor.top - popover.offsetHeight}px`;
    }

    function open() {
        if (activeChart?.element !== chart) {
            activeChart?.close();
            activeChart = { element: chart, close, position };
        }
        popover.hidden = false;
        position();
        trigger.setAttribute('aria-expanded', 'true');
    }

    chart.addEventListener('pointerenter', (event) => {
        if (event.pointerType !== 'touch') {
            hovering = true;
            open();
        }
    });
    chart.addEventListener('pointerleave', () => {
        hovering = false;
        if (!pinned && !chart.querySelector(':focus-visible') && !popover.hidden) close();
    });
    trigger.addEventListener('focus', () => {
        if (trigger.matches(':focus-visible')) open();
    });
    chart.addEventListener('focusout', (event) => {
        if (!chart.contains(event.relatedTarget) && !hovering && !pinned && !popover.hidden) close();
    });
    trigger.addEventListener('click', () => {
        if (pinned) {
            close();
        } else {
            pinned = true;
            open();
        }
    });
}

window.addEventListener('resize', () => activeChart?.position());
document.querySelector('.app-viewport')?.addEventListener('scroll', () => activeChart?.position(), { passive: true });

document.addEventListener('pointerdown', (event) => {
    if (activeChart && !activeChart.element.contains(event.target)) activeChart.close();
});
document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && activeChart) activeChart.close();
});
