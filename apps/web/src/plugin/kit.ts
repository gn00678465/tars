import { MCP_CLIENT_ID_CHARS, MCP_CLIENT_SECRET_CHARS } from "@tars/protocol";
import { useId, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/**
 * What the Plugin page's chunk draws with, handed to it from the first load. Imported there,
 * React and Base UI would be reached by a third lazy chunk beside A2UI's and the composer's menus,
 * and the bundler then moves them out of index into a shared chunk: about 3 kB more gzip on every
 * first visit (bundle.test.ts). Holds while the page's chunk imports nothing but types.
 */
export const PLUGIN_KIT = {
  MCP_CLIENT_ID_CHARS,
  MCP_CLIENT_SECRET_CHARS,
  useId,
  useState,
  Dialog,
  DialogContent,
  DialogTitle,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
};

export type PluginKit = typeof PLUGIN_KIT;
