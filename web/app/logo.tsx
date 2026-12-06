// The round logo in the middle of the nav: the Ether8 ghost (public/brand/ether8_icon.svg), drawn
// as a mask so it takes the theme's colours. Decorative; the link around it carries the name.
export function Logo() {
  return <span aria-hidden="true" className="logo-mark" />;
}

/**
 * The looping brand animation in the header's empty top-right space (search and auction): light
 * or dark by colour scheme, and the static wordmark when reduced motion is asked for. Decorative,
 * since the nav already names the site.
 */
export function BrandLoop() {
  return (
    <picture className="brand-loop">
      <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcSet="/brand/ether8-wordmark-dark.svg" />
      <source media="(prefers-reduced-motion: reduce)" srcSet="/brand/ether8-wordmark-light.svg" />
      <source media="(prefers-color-scheme: dark)" srcSet="/brand/ether8-loop-dark.svg" />
      <img src="/brand/ether8-loop-light.svg" alt="" aria-hidden="true" height={40} />
    </picture>
  );
}
