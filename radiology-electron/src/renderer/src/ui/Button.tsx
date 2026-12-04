/* VENDORED-FROM trainingapp@ce6b7c6 (patched: see PATCHES.md) */
import { forwardRef, type ButtonHTMLAttributes, type MouseEvent } from 'react';
import { Icon, type IconName } from './icons';
import { cx } from './cx';
import { Tooltip, type TooltipProps } from './Overlays';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'md' | 'sm';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Shows a spinner, sets aria-busy, and blocks activation. */
  loading?: boolean;
}

/**
 * Native <button>. "Disabled" is conveyed with aria-disabled (the control stays
 * focusable and announced) and activation is suppressed; `disabled` itself is
 * left to callers that truly want the native behavior.
 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
  variant = 'secondary',
  size = 'md',
  loading = false,
  className,
  children,
  onClick,
  type = 'button',
  ...rest
  },
  ref
) {
  const inert = loading || rest['aria-disabled'] === true || rest['aria-disabled'] === 'true';
  const handleClick = (e: MouseEvent<HTMLButtonElement>) => {
    if (inert) {
      e.preventDefault();
      return;
    }
    onClick?.(e);
  };
  return (
    <button
      ref={ref}
      type={type}
      {...rest}
      className={cx('ui-button', `ui-button--${variant}`, `ui-button--${size}`, 'ui-focusable', className)}
      aria-busy={loading || undefined}
      aria-disabled={inert || undefined}
      onClick={handleClick}
    >
      {loading ? <span className="ui-spinner" aria-hidden="true" /> : null}
      {children}
    </button>
  );
});

export interface IconButtonProps
  extends Omit<ButtonProps, 'children' | 'aria-label'> {
  /** Required accessible name; also shown as a Tooltip on hover and keyboard focus. */
  'aria-label': string;
  icon: IconName;
  /** Tooltip placement; defaults to 'bottom' (use 'top' for bottom-anchored controls). */
  tooltipPlacement?: TooltipProps['placement'];
  /** Icon size in px (defaults to the Icon default, 20). */
  iconSize?: number;
}

/** Forwards its ref to the native <button> (e.g. a Dialog `initialFocus` ref, focus restore). */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon, className, size = 'md', variant = 'ghost', tooltipPlacement, iconSize, title, ...rest },
  ref
) {
  return (
    <Tooltip content={title ?? rest['aria-label']} placement={tooltipPlacement}>
      <Button ref={ref} {...rest} size={size} variant={variant} className={cx('ui-icon-button', className)}>
        <Icon name={icon} size={iconSize} />
      </Button>
    </Tooltip>
  );
});
