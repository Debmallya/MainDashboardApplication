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

for (const composition of document.querySelectorAll('[data-capacity-composition]')) {
    const ring = composition.querySelector('[data-ring-slices]');
    const slices = JSON.parse(ring.dataset.ringSlices);
    const label = ring.querySelector('[data-ring-label]');
    const share = ring.querySelector('[data-ring-share]');
    const amount = ring.querySelector('[data-ring-amount]');
    const initial = [label.textContent, share.textContent, amount.textContent];
    const reset = composition.querySelector('[data-ring-reset]');
    const categories = [...composition.querySelectorAll('[data-ring-focus]')];
    const categoryDetails = new Map(categories.map((category) => [category.dataset.ringFocus, category.dataset]));
    const usage = JSON.parse(ring.dataset.ringUsage);
    const usedShare = Number.parseFloat(ring.style.getPropertyValue('--used-share'));
    const inner = ring.querySelector('.capacity-ring-inner');
    const center = ring.querySelector('.capacity-ring-label');
    const tooltip = composition.querySelector('[data-ring-tooltip]');
    const [tooltipTitle, tooltipAmount, tooltipBytes] = tooltip.children;

    function hideTooltip() {
        tooltip.hidden = true;
    }

    function showSlice(event) {
        if (event.pointerType === 'touch') return;
        const rect = ring.getBoundingClientRect();
        const x = event.clientX - rect.left - rect.width / 2;
        const y = event.clientY - rect.top - rect.height / 2;
        const distance = Math.hypot(x, y);
        const angle = (Math.atan2(x, -y) / (2 * Math.PI) * 100 + 100) % 100;
        const innerRadius = inner.getBoundingClientRect().width / 2;
        let detail;
        if (distance <= rect.width / 2 && distance >= innerRadius) {
            detail = categoryDetails.get(slices.find((slice) => angle < slice.end)?.index);
        } else if (distance >= center.getBoundingClientRect().width / 2 && distance < innerRadius - inner.clientLeft) {
            detail = usage[angle < usedShare ? 0 : 1];
        }
        if (!detail) {
            hideTooltip();
            return;
        }

        tooltipTitle.textContent = detail.ringName;
        tooltipAmount.textContent = `${detail.ringValue} · ${detail.ringPercent} of capacity`;
        tooltipBytes.textContent = detail.ringBytes;
        tooltip.hidden = false;
        const margin = 8;
        const gap = 12;
        const left = Math.min(event.clientX + gap, window.innerWidth - tooltip.offsetWidth - margin);
        const below = event.clientY + gap;
        const top = below + tooltip.offsetHeight + margin <= window.innerHeight
            ? below : event.clientY - tooltip.offsetHeight - gap;
        tooltip.style.left = `${Math.max(margin, left)}px`;
        tooltip.style.top = `${Math.max(margin, top)}px`;
    }

    ring.addEventListener('pointermove', showSlice);
    ring.addEventListener('pointerleave', hideTooltip);
    ring.addEventListener('pointercancel', hideTooltip);
    window.addEventListener('resize', hideTooltip);
    document.querySelector('.app-viewport')?.addEventListener('scroll', hideTooltip, { passive: true });

    function select(category = null) {
        const selected = category?.dataset;
        for (const option of categories) option.setAttribute('aria-pressed', String(option === category));
        reset.setAttribute('aria-pressed', String(!selected));
        if (selected) {
            const stops = slices.map((slice) => {
                const color = slice.index === selected.ringFocus ? slice.color : 'var(--ring-muted-slice)';
                return `${color} ${slice.interval}`;
            });
            ring.style.setProperty('--capacity-focus-gradient', stops.join(', '));
            label.textContent = selected.ringName;
            share.textContent = selected.ringPercent;
            amount.textContent = selected.ringValue;
        } else {
            ring.style.removeProperty('--capacity-focus-gradient');
            [label.textContent, share.textContent, amount.textContent] = initial;
        }
    }

    for (const category of categories) {
        category.addEventListener('click', () => select(category.getAttribute('aria-pressed') === 'true' ? null : category));
    }
    reset.addEventListener('click', () => select());
}

for (const chart of document.querySelectorAll('[data-chart-highlights]')) {
    const buttons = [...chart.querySelectorAll('[data-chart-highlight]')];
    const segments = chart.querySelectorAll('[data-chart-segment]');

    for (const button of buttons) {
        button.addEventListener('click', () => {
            const active = button.getAttribute('aria-pressed') === 'true' ? buttons[0] : button;
            const key = active.dataset.chartHighlight;
            for (const option of buttons) option.setAttribute('aria-pressed', String(option === active));
            for (const segment of segments) {
                segment.classList.toggle('segment-muted', Boolean(key && segment.dataset.chartSegment !== key));
            }
        });
    }
}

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
