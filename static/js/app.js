// Dark Mode Toggle Logic
document.addEventListener('DOMContentLoaded', () => {
    const isDarkMode = localStorage.getItem('chatify_theme') === 'dark';
    if (isDarkMode) {
        document.body.classList.add('dark-mode');
        document.body.classList.remove('light-mode');
    } else {
        document.body.classList.add('light-mode');
        document.body.classList.remove('dark-mode');
    }
});
