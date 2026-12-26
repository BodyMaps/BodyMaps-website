import { forwardRef, type ButtonHTMLAttributes } from "react";
import "./GuidedDialog.css";

type Props = ButtonHTMLAttributes<HTMLButtonElement> & { secondary?: boolean };

export const GuidedAction = forwardRef<HTMLButtonElement, Props>(
  function GuidedAction({ secondary, ...props }, ref) {
    return <button ref={ref} type="button" className={secondary ? "guided-action is-secondary" : "guided-action"} {...props} />;
  },
);
