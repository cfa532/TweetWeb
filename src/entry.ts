import i18n from './i18n'
import { isWeChatBrowser } from './lib'

function confirmWeChatVisit(): boolean {
    if (!isWeChatBrowser()) return true

    const key = 'tweetweb.wechatConfirmed'
    try {
        if (localStorage.getItem(key) === '1') return true
    } catch {
        // WeChat can restrict persistent site storage.
    }

    // Keep the existing prompt for both domain and provider tweet links.
    const route = location.hash.slice(1) || location.pathname
    const message = /^\/?tweet\//.test(route) ? 'download.openInDefaultBrowser' : 'botVerification'
    if (!window.confirm(i18n.global.t(message))) return false

    try {
        localStorage.setItem(key, '1')
    } catch {
        // The current visit is confirmed even if WeChat cannot remember it.
    }
    return true
}

// Importing the app initializes stores and reads browser caches. A declined
// or suppressed prompt must leave those modules unloaded even without history.
if (confirmWeChatVisit()) {
    void import('./main')
} else {
    history.back()
}
