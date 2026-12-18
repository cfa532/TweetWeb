import './assets/main.css'
import 'bootstrap/dist/css/bootstrap.min.css';

import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { router } from './router'
import i18n from './i18n'
import App from './App.vue'

// Import the FontAwesome core
import { library } from '@fortawesome/fontawesome-svg-core';
// Import specific icons
import { faPlay, faPause, faCopy, faPen, faTrashCan, faHeart as fasHeart, faBookmark as fasBookmark, faRetweet, faShareFromSquare, faComment as fasComment, faCircleXmark, faPaperclip, faLink, faSliders, faCircleCheck, faTriangleExclamation, faCircleInfo, faXmark } from '@fortawesome/free-solid-svg-icons';
import { faHeart as farHeart, faBookmark as farBookmark, faComment as farComment } from '@fortawesome/free-regular-svg-icons';

// Import the FontAwesomeIcon component
import { FontAwesomeIcon } from '@fortawesome/vue-fontawesome';

// Start analytics only after confirmation, before the router's first page view.
window.dataLayer = window.dataLayer || []
window.gtag = function () { window.dataLayer.push(arguments) }
window.gtag('js', new Date())
window.gtag('config', 'G-2MSRSGBLC6')
const analyticsScript = document.createElement('script')
analyticsScript.async = true
analyticsScript.src = 'https://www.googletagmanager.com/gtag/js?id=G-2MSRSGBLC6'
document.head.appendChild(analyticsScript)

// Add icons to the library
library.add(faPlay, faPause, faCopy, faPen, faTrashCan, fasHeart, fasBookmark, faRetweet, faShareFromSquare, fasComment, faCircleXmark, faPaperclip, faLink, faSliders, faCircleCheck, faTriangleExclamation, faCircleInfo, faXmark);
// Regular icons (outline variants) - cast needed due to fontawesome-common-types version mismatch
[farHeart, farBookmark, farComment].forEach(icon => library.add(icon as any));

const app = createApp(App)

app.component('font-awesome-icon', FontAwesomeIcon);
app.use(createPinia())
app.use(i18n)
app.use(router)

// vue-router does not disable the browser's native scroll restoration. Left on
// 'auto', the browser fires a late async restore on back/forward that competes
// with our own restore (see composables/useScrollRestore) and — because
// vue-router rewrites history.state — parks the page at the top. Take manual
// control so our synchronous restore is the only one that runs.
if ('scrollRestoration' in history) history.scrollRestoration = 'manual'

app.mount('#app')
