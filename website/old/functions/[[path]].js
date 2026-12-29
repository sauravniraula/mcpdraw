// Desktop apps up to 0.4.6 and AI apps that were connected at the old address follow no redirects, so they are answered here.
// public/_routes.json says what they ask for. Everything else is a page, and public/_redirects leads to the new address.
export const onRequest = ({ request, env }) => env.APP.fetch(request)
