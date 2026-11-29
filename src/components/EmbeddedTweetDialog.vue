<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useTweetStore } from '@/stores'

const props = defineProps<{
  tweet?: Tweet | null
  editedTweetId?: MimeiId
}>()
const emit = defineEmits<{
  save: [tweet: Tweet]
  cancel: []
}>()
const { t } = useI18n()
const tweetStore = useTweetStore()
const dialog = ref<HTMLDialogElement>()
const tweetId = ref(props.tweet?.mid ?? '')
const userId = ref(props.tweet?.authorId ?? '')
const loading = ref(false)
const error = ref('')
let active = true

onMounted(() => dialog.value?.showModal())
onUnmounted(() => { active = false })

async function addTweet() {
  if (loading.value) return
  const mid = tweetId.value.trim()
  const authorId = userId.value.trim()
  error.value = ''
  if (!/^[A-Za-z0-9_-]+$/.test(mid) || (authorId && !/^[A-Za-z0-9_-]+$/.test(authorId))) {
    error.value = t('editor.invalidEmbedIds')
    return
  }
  if (mid === props.editedTweetId) {
    error.value = t('editor.cannotEmbedSelf')
    return
  }

  loading.value = true
  try {
    // Follow detail loading's author-first ordinary read, discovering tweet
    // providers when no author route is available. No recovery sync is forced.
    const author = authorId
      ? await tweetStore.getUser(authorId, true).catch(() => undefined)
      : undefined
    const embedded = await tweetStore.fetchTweet(mid, author?.mid, false, true, false)
    if (!active) return
    if (!embedded) throw new Error(t('tweet.tweetNotFoundDesc'))
    if (authorId && embedded.authorId !== authorId) {
      throw new Error(t('editor.embedAuthorMismatch'))
    }
    if (author) embedded.author = author
    emit('save', embedded)
  } catch (err) {
    if (active) error.value = err instanceof Error ? err.message : String(err)
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" class="embed-dialog" aria-labelledby="embed-dialog-title"
      :aria-busy="loading" @cancel.prevent="emit('cancel')" @click.stop @keydown.stop @paste.stop>
      <form @submit.prevent="addTweet">
        <h2 id="embed-dialog-title">{{ $t('editor.embedTweet') }}</h2>
        <label for="embed-tweet-id">{{ $t('editor.embedTweetId') }}</label>
        <input id="embed-tweet-id" v-model="tweetId" class="form-control" required autofocus
          autocomplete="off" autocapitalize="off" spellcheck="false" :disabled="loading" />
        <label for="embed-user-id">{{ $t('editor.embedUserId') }}</label>
        <input id="embed-user-id" v-model="userId" class="form-control"
          autocomplete="off" autocapitalize="off" spellcheck="false" :disabled="loading" />
        <p v-if="error" class="alert alert-danger" role="alert">{{ error }}</p>
        <div class="embed-dialog-actions">
          <button type="button" class="btn btn-secondary" @click="emit('cancel')">{{ $t('common.cancel') }}</button>
          <button type="submit" class="btn btn-primary" :disabled="loading || !tweetId.trim()">
            <span v-if="loading" class="spinner-border spinner-border-sm" aria-hidden="true"></span>
            {{ $t('editor.addEmbed') }}
          </button>
        </div>
      </form>
    </dialog>
  </Teleport>
</template>

<style scoped>
.embed-dialog {
  width: min(440px, calc(100% - 32px));
  padding: 20px;
  border: 1px solid #c5ced8;
  border-radius: 10px;
  color: #212529;
  background: #fff;
}
.embed-dialog::backdrop { background: #0008; }
h2 { margin: 0 0 16px; font-size: 1.2rem; }
label { display: block; margin: 12px 0 4px; }
.alert { margin: 12px 0 0; overflow-wrap: anywhere; }
.embed-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 20px; }
</style>
