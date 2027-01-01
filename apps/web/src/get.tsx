import { Download, Globe, type LucideIcon, Puzzle, Smartphone } from 'lucide-react'
import type { ReactNode } from 'react'
import { LinkButton, Panel } from './ui.tsx'

const REPOSITORY = 'https://github.com/cre8/nefolio'
/** The names of the files are set in `.github/workflows/android.yml`. */
const download = (file: string) => `${REPOSITORY}/releases/latest/download/${file}`
/** A page of `docs/`, see `apps/docs`. */
const doc = (page: string) => `https://docs.nefolio.eudi-wallet.dev/${page}`

const DOCS = [
  { href: doc('features'), label: 'Everything that works, and what is missing' },
  { href: doc('protocols'), label: 'How it uses the protocols' },
  { href: doc('testing'), label: 'Test it against others' },
  { href: `${REPOSITORY}/releases`, label: 'All builds' },
  { href: REPOSITORY, label: 'Source code' },
]

/** What the wallet is and where to get it. Everyone can open it, so it must not need a session. */
export const GetPage = () => (
  <main className="mx-auto max-w-lg space-y-4 px-5 pt-[max(2.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))]">
    <header className="space-y-2 pb-4 text-center">
      <img src="/icon-192.png" alt="" width={80} height={80} className="mx-auto mb-4 rounded-3xl" />
      <h1 className="font-semibold text-3xl tracking-tight">Nefolio</h1>
      <p className="text-balance text-lg text-muted">
        A cloud wallet to test EUDI issuers and verifiers with. Use the same credentials in all three.
      </p>
    </header>

    <p className="rounded-2xl bg-warn p-4 text-on-warn text-sm">
      <strong className="font-semibold">For testing only.</strong> The server keeps the keys in software, and can use
      them without you. Don't add real credentials.
    </p>

    <Client Icon={Globe} title="In the browser">
      <p>
        Scan a QR code or paste a link. Works on a computer, Android and iPhone, with nothing to install. There is no
        iPhone app.
      </p>
      <LinkButton href="/">Open the wallet</LinkButton>
    </Client>

    <Client Icon={Smartphone} title="Android app">
      <p>
        Opens when you tap the link of an issuer or verifier, and answers the Digital Credentials API. It uses the
        wallet at nefolio.eudi-wallet.dev, or one on your own server.
      </p>
      <LinkButton href={download('nefolio.apk')}>
        <Download size={18} />
        Download the app
      </LinkButton>
      <Steps>
        <li>Open the downloaded file on the phone.</li>
        <li>Allow your browser to install apps when Android asks.</li>
        <li>To update it, install the latest build over it.</li>
      </Steps>
      <TextLink href={doc('android')}>More about the app</TextLink>
    </Client>

    <Client Icon={Puzzle} title="Browser extension">
      <p>
        Does the same on a computer, in Chrome or another browser based on Chromium 120 or later. While it is on, it
        runs on every website.
      </p>
      <LinkButton href={download('nefolio-extension.zip')}>
        <Download size={18} />
        Download the extension
      </LinkButton>
      <Steps>
        <li>Unzip the file, and keep the folder where it is.</li>
        <li>
          Open <code className="break-all">chrome://extensions</code> and turn on Developer mode.
        </li>
        <li>Choose Load unpacked, and select the folder nefolio-extension.</li>
        <li>Reload the pages that are already open.</li>
        <li>To update it, replace the folder and reload the extension there.</li>
      </Steps>
      <TextLink href={doc('browser-extension')}>More about the extension</TextLink>
    </Client>

    <Panel>
      <h2 className="font-semibold text-lg">What it supports</h2>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
        <li>Receiving credentials with OpenID4VCI 1.0</li>
        <li>Presenting them with OpenID4VP 1.0 and DCQL</li>
        <li>SD-JWT VC and ISO mdoc</li>
        <li>Trust lists, registration certificates and status lists</li>
      </ul>
      <p className="mt-2 text-muted text-sm">
        Proximity is not planned, as the wallet is for issuers and verifiers that are online.
      </p>
      <ul className="mt-2">
        {DOCS.map(({ href, label }) => (
          <li key={href}>
            <TextLink href={href}>{label}</TextLink>
          </li>
        ))}
      </ul>
    </Panel>
  </main>
)

const Client = ({ Icon, title, children }: { Icon: LucideIcon; title: string; children: ReactNode }) => (
  <Panel>
    <h2 className="flex items-center gap-2 font-semibold text-lg">
      <Icon size={20} className="shrink-0" />
      {title}
    </h2>
    <div className="mt-2 space-y-3 text-sm">{children}</div>
  </Panel>
)

const Steps = ({ children }: { children: ReactNode }) => (
  <ol className="list-decimal space-y-1 pl-5 text-muted">{children}</ol>
)

const TextLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <a
    href={href}
    target="_blank"
    rel="noreferrer"
    className="inline-flex min-h-11 items-center font-semibold text-sm underline underline-offset-4"
  >
    {children}
  </a>
)
