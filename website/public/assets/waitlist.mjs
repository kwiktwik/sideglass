// Sends the waitlist form without leaving the page. Without JavaScript the form posts normally.
const form = document.querySelector('[data-waitlist]')
const status = document.querySelector('[data-waitlist-status]')
form?.addEventListener('submit', async (event) => {
  event.preventDefault()
  const button = form.querySelector('button')
  button.disabled = true
  try {
    const response = await fetch(form.action, { method: 'POST', body: new FormData(form), headers: { accept: 'application/json' } })
    const body = await response.json()
    if (body.ok) {
      form.replaceChildren()
      status.textContent = "You're on the list. We'll email you when Sideglass Cloud opens."
    } else {
      status.textContent = body.error || 'That did not work. Try again in a minute.'
    }
  } catch {
    status.textContent = 'That did not work. Try again in a minute.'
  } finally {
    button.disabled = false
  }
})
