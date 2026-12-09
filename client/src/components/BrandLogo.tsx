const SIZE = {
  xs: { mark: 'h-4 w-4', full: 'h-4', text: 'text-xs' },
  sm: { mark: 'h-6 w-6', full: 'h-6', text: 'text-sm' },
  md: { mark: 'h-7 w-7', full: 'h-7', text: 'text-lg' },
  lg: { mark: 'h-10 w-10', full: 'h-10', text: 'text-2xl' },
} as const;

export default function BrandLogo({
  variant = 'full',
  size = 'md',
  className = '',
  alt = 'Agent Hub',
}: {
  variant?: 'full' | 'mark';
  size?: 'xs' | 'sm' | 'md' | 'lg';
  className?: string;
  alt?: string;
}) {
  if (variant === 'mark') {
    return (
      <img
        src="/logo-mark.png?v=4"
        alt={alt}
        className={`${SIZE[size].mark} ${className}`.trim()}
        data-testid="brand-logo-mark"
      />
    );
  }
  // The full logo's lettering is white in the image, so light mode pairs the
  // mark with a text wordmark instead.
  return (
    <>
      <img
        src="/logo.png?v=4"
        alt={alt}
        className={`${SIZE[size].full} w-auto hidden dark:block ${className}`.trim()}
        data-testid="brand-logo"
      />
      <span
        {...(alt ? { role: 'img', 'aria-label': alt } : { 'aria-hidden': true })}
        className={`${SIZE[size].full} inline-flex items-center gap-2 dark:hidden ${className}`.trim()}
        data-testid="brand-logo-light"
      >
        <img src="/logo-mark.png?v=4" alt="" className="h-full w-auto" />
        <span
          aria-hidden
          className={`${SIZE[size].text} font-semibold text-gray-100 whitespace-nowrap`}
        >
          Agent Hub
        </span>
      </span>
    </>
  );
}
