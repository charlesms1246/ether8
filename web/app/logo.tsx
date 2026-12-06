// The round logo in the middle of the nav: the Ether8 ghost (public/brand/ether8_icon.svg), drawn
// as a mask so it takes the theme's colours. Decorative; the link around it carries the name.
export function Logo() {
  return <span aria-hidden="true" className="logo-mark" />;
}

/**
 * The looping brand animation at the header's top left (search and auction), with the static
 * wordmark when reduced motion is asked for. The site is light only. Decorative, since the nav
 * already names the site.
 */
export function BrandLoop() {
  return (
    <picture className="brand-loop" aria-hidden="true">
      <source media="(prefers-reduced-motion: reduce)" srcSet="/brand/ether8-wordmark-light.svg" />
      <img src="/brand/ether8-loop-light.svg" alt="" aria-hidden="true" height={40} />
    </picture>
  );
}
