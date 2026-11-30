import type { ReactNode } from 'react';
import BrandLogo from './BrandLogo';

export const PRIVACY_PATH = '/privacy';
export const TERMS_PATH = '/terms';
const LAST_UPDATED = 'November 30, 2026';

export type LegalPageKind = 'privacy' | 'terms';

/**
 * Legal pages are public: Google's OAuth consent screen links to them and its
 * reviewers load them signed out, so they render before the auth gate.
 */
export function getLegalPageForPath(pathname: string): LegalPageKind | null {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  if (normalized === PRIVACY_PATH) return 'privacy';
  if (normalized === TERMS_PATH) return 'terms';
  return null;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="text-base font-semibold text-white">{title}</h2>
      <div className="space-y-2 text-sm leading-6 text-gray-300">{children}</div>
    </section>
  );
}

function LegalLayout({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="min-h-screen overflow-y-auto bg-gray-900 px-4 py-10">
      <article className="mx-auto max-w-3xl space-y-6 rounded-lg border border-gray-700 bg-gray-800 p-6 sm:p-10">
        <header className="space-y-3">
          <BrandLogo size="md" />
          <h1 className="text-2xl font-semibold text-white">{title}</h1>
          <p className="text-xs text-gray-400">Last updated: {LAST_UPDATED}</p>
        </header>
        {children}
        <footer className="flex gap-4 border-t border-gray-700 pt-4 text-xs text-gray-400">
          <a href={PRIVACY_PATH} className="hover:text-gray-200">
            Privacy Policy
          </a>
          <a href={TERMS_PATH} className="hover:text-gray-200">
            Terms of Service
          </a>
          <a href="/" className="hover:text-gray-200">
            Agent Hub
          </a>
        </footer>
      </article>
    </div>
  );
}

export function PrivacyPolicyPage() {
  return (
    <LegalLayout title="Privacy Policy">
      <p className="text-sm leading-6 text-gray-300">
        Agent Hub is a workspace for running AI coding and productivity agents. This policy explains
        what data Agent Hub collects, how it is used, and the choices you have.
      </p>

      <Section title="Information we collect">
        <ul className="list-disc space-y-1 pl-5">
          <li>Account details: your name, email address, and organization membership.</li>
          <li>
            Content you create: chat sessions, messages, files, kanban cards, wiki pages, and other
            project data you store in Agent Hub.
          </li>
          <li>
            Usage and diagnostic data: logs, error reports, and session replays used to operate and
            troubleshoot the service.
          </li>
          <li>Data from integrations you choose to connect, such as Google, GitHub, or Slack.</li>
        </ul>
      </Section>

      <Section title="Google user data">
        <p>
          If you connect a Google account, Agent Hub requests only the access you approve on
          Google&apos;s consent screen. Depending on the features you enable, this can include your
          basic profile and email address, Google Calendar, Gmail, Google Chat, Google Sheets,
          Google Drive, and Google Docs.
        </p>
        <p>
          Agent Hub uses this data only to provide the features you request, such as letting an
          agent read your calendar, draft or send email on your behalf, or read and update a
          spreadsheet or document you point it at. OAuth tokens are stored encrypted on the server
          and are never shared with the browser or with third parties.
        </p>
        <p>
          Agent Hub&apos;s use and transfer of information received from Google APIs to any other
          app will adhere to the{' '}
          <a
            href="https://developers.google.com/terms/api-services-user-data-policy"
            className="text-emerald-400 underline hover:text-emerald-300"
            target="_blank"
            rel="noreferrer"
          >
            Google API Services User Data Policy
          </a>
          , including the Limited Use requirements. Specifically:
        </p>
        <ul className="list-disc space-y-1 pl-5">
          <li>We do not sell Google user data.</li>
          <li>We do not use Google user data for advertising.</li>
          <li>
            We do not use Google user data to develop, improve, or train generalized AI or machine
            learning models.
          </li>
          <li>
            Humans do not read your Google data unless you give explicit consent, it is needed for
            security purposes or to comply with law, or it is aggregated and anonymized for internal
            operations.
          </li>
          <li>
            Google data is transferred to the AI model provider that runs your agent only when an
            agent you started needs it to complete the task you asked for.
          </li>
        </ul>
      </Section>

      <Section title="How we use information">
        <ul className="list-disc space-y-1 pl-5">
          <li>To provide, maintain, and secure Agent Hub.</li>
          <li>To run the agents and integrations you configure.</li>
          <li>To respond to support requests and diagnose problems.</li>
        </ul>
      </Section>

      <Section title="Sharing">
        <p>
          We do not sell personal information. We share data only with service providers that host
          and operate Agent Hub (including AI model providers that process prompts you send), when
          you direct us to through an integration, or when required by law.
        </p>
      </Section>

      <Section title="Retention and deletion">
        <p>
          We keep your data for as long as your account is active or as needed to provide the
          service. You can disconnect a Google account at any time from Settings, which deletes the
          stored tokens, or revoke access from your Google Account permissions page. You can ask us
          to delete your account and associated data by contacting the administrator of your Agent
          Hub organization.
        </p>
      </Section>

      <Section title="Security">
        <p>
          Data is transmitted over TLS, and credentials and integration tokens are encrypted at
          rest. No method of transmission or storage is completely secure, but we work to protect
          your information.
        </p>
      </Section>

      <Section title="Changes">
        <p>
          We may update this policy. Material changes will be reflected by the date at the top of
          this page.
        </p>
      </Section>

      <Section title="Contact">
        <p>
          Questions about this policy can be sent to the administrator of your Agent Hub
          organization.
        </p>
      </Section>
    </LegalLayout>
  );
}

export function TermsOfServicePage() {
  return (
    <LegalLayout title="Terms of Service">
      <p className="text-sm leading-6 text-gray-300">
        These terms govern your use of Agent Hub. By signing in or using the service, you agree to
        them.
      </p>

      <Section title="Accounts">
        <p>
          You are responsible for your account credentials and for activity under your account. Tell
          your organization administrator promptly if you suspect unauthorized access.
        </p>
      </Section>

      <Section title="Acceptable use">
        <ul className="list-disc space-y-1 pl-5">
          <li>Do not use Agent Hub for unlawful, harmful, or abusive activity.</li>
          <li>Do not attempt to disrupt the service or access data you are not authorized to.</li>
          <li>Comply with the terms of any third-party service you connect, including Google.</li>
        </ul>
      </Section>

      <Section title="Your content">
        <p>
          You keep ownership of the content and data you bring to Agent Hub. You grant us the
          permissions needed to host and process it to provide the service. You are responsible for
          reviewing the actions agents take on your behalf, including messages sent and files
          changed.
        </p>
      </Section>

      <Section title="Third-party services">
        <p>
          Agent Hub connects to services such as Google, GitHub, Slack, and AI model providers at
          your direction. Your use of those services is governed by their own terms. Our handling of
          Google user data is described in the{' '}
          <a href={PRIVACY_PATH} className="text-emerald-400 underline hover:text-emerald-300">
            Privacy Policy
          </a>
          .
        </p>
      </Section>

      <Section title="AI output">
        <p>
          Agents generate output with AI models that can be wrong or incomplete. Review agent output
          before relying on it.
        </p>
      </Section>

      <Section title="Disclaimer and limitation of liability">
        <p>
          Agent Hub is provided &quot;as is&quot; without warranties of any kind. To the extent
          permitted by law, we are not liable for indirect, incidental, or consequential damages
          arising from your use of the service.
        </p>
      </Section>

      <Section title="Termination">
        <p>
          You may stop using Agent Hub at any time. We may suspend or end access for violations of
          these terms.
        </p>
      </Section>

      <Section title="Changes">
        <p>
          We may update these terms. Continued use after changes take effect means you accept the
          updated terms.
        </p>
      </Section>
    </LegalLayout>
  );
}

export default function LegalPage({ kind }: { kind: LegalPageKind }) {
  return kind === 'privacy' ? <PrivacyPolicyPage /> : <TermsOfServicePage />;
}
