// The command bus. Everything that mutates a document from the outside
// (MCP tools today, plugins tomorrow) goes through these typed commands,
// which the editor executes as normal undoable operations.

export type CommandName =
  | 'list_projects'
  | 'create_project'
  | 'open_project'
  | 'list_tabs'
  | 'switch_tab'
  | 'show_tab'
  | 'get_document'
  | 'list_pages'
  | 'create_page'
  | 'set_current_page'
  | 'get_selection'
  | 'set_selection'
  | 'get_node'
  | 'find_nodes'
  | 'create_frame'
  | 'create_rectangle'
  | 'create_ellipse'
  | 'create_text'
  | 'text_on_path'
  | 'create_svg'
  | 'create_image'
  | 'update_node'
  | 'delete_nodes'
  | 'group_nodes'
  | 'export_png'
  | 'get_screenshot'
  | 'create_shape'
  | 'create_spec'
  | 'list_specs'
  | 'update_spec'
  | 'create_code'
  | 'list_annotations'
  | 'create_annotation'
  | 'resolve_annotation'
  | 'ungroup_nodes'
  | 'link_spec'
  | 'list_guidelines'
  | 'get_guideline'
  | 'create_guideline'
  | 'update_guideline'
  | 'place_guideline'
  | 'link_guideline'
  | 'get_guideline_image'
  | 'place_guideline_image'
  | 'add_variant'
  | 'set_variant'
  | 'add_component_property'
  | 'set_instance_properties'
  | 'list_styles'
  | 'create_style'
  | 'update_style'
  | 'delete_style'
  | 'create_component'
  | 'create_instance'
  | 'detach_instance'
  | 'outline_stroke'
  | 'remove_background'
  | 'boolean_operation'
  | 'flatten_nodes'
  | 'duplicate_nodes'
  | 'reorder_nodes'
  | 'align_nodes'
  | 'update_page'
  | 'delete_page'
  | 'export_svg'
  | 'export_pdf'
  | 'zoom_to'
  | 'get_prototype'
  | 'present'

export interface CommandRequest {
  id: string
  name: CommandName
  args: Record<string, unknown>
  /** nickname of the AI client behind an MCP call: the editor shows its cursor on the layer it touched */
  client?: string
}

export interface CommandResponse {
  id: string
  ok: boolean
  result?: unknown
  error?: string
}
