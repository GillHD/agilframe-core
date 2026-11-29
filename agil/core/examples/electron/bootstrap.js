const query = new URLSearchParams(location.search);
document.getElementById('message').textContent = query.get('error') || 'Не удалось открыть звонок.';
document.getElementById('server').textContent = query.get('server') || 'Адрес Core не задан';
