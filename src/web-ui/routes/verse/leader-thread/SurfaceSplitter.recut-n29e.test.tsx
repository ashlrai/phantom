import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { SurfaceSplitter } from './SurfaceSplitter.js';

it('uses the narrowed pane bounds for the next keyboard resize', () => {
  const onSplit = vi.fn();
  const onKeep = vi.fn();
  const { rerender } = render(
    <SurfaceSplitter split={64} paneWidth={() => 1280} onSplit={onSplit} onKeep={onKeep} />,
  );
  const divider = screen.getByRole('separator', { name: 'Resize the session conversation' });
  expect(divider).toHaveAttribute('aria-valuenow', '64');

  rerender(<SurfaceSplitter split={64} paneWidth={() => 900} onSplit={onSplit} onKeep={onKeep} />);

  expect(divider).toHaveAttribute('aria-valuemin', '38');
  expect(divider).toHaveAttribute('aria-valuemax', '53');
  expect(divider).toHaveAttribute('aria-valuenow', '53');
  expect(onSplit).not.toHaveBeenCalled();
  expect(onKeep).not.toHaveBeenCalled();

  fireEvent.keyDown(divider, { key: 'ArrowRight' });

  expect(onSplit).toHaveBeenCalledExactlyOnceWith(51);
  expect(onKeep).toHaveBeenCalledExactlyOnceWith(51);
});
