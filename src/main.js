import { createApp } from 'vue';
import App from './App.vue';
import { installWindowDrag } from './dragWindows.mjs';

createApp(App).mount('#app');
installWindowDrag();
