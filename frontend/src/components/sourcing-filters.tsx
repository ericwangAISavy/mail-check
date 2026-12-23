import { useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { api, request } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog"

import SourcingCompanyLimits from "./sourcing-company-limits"
import SourcingRoleFilters from "./sourcing-role-filters"

export default function SourcingFilters({accountId}:{accountId?:number|null}) {
  const [view,setView]=useState<"companies"|"roles"|"limits">("companies")
  const client = useQueryClient()
  const query = useQuery({queryKey:["sourcing-filters"],queryFn:({ signal }) =>request<{companies:string[]}>("/api/sourcing/filters", { signal })})
  const [draft,setDraft] = useState<string | null>(null)
  const save = useMutation({mutationFn:()=>api.post<{companies:string[]}>("/api/sourcing/filters",{companies:(draft ?? query.data?.companies.join("\n") ?? "").split("\n").map(s=>s.trim()).filter(Boolean)}),onSuccess:data=>{client.setQueryData(["sourcing-filters"],data);setDraft(null)}})
  return <DialogContent style={{maxHeight:"90dvh",overflowY:"auto"}}><DialogTitle>Job link filters</DialogTitle>
    <DialogDescription>New rows that match are left out. Existing links stay.</DialogDescription>
    <div role="group" aria-label="Job filter type" style={{display:"flex",flexWrap:"wrap",gap:8}}>
      <Button aria-pressed={view==="companies"} variant={view==="companies"?"default":"outline"} onClick={()=>setView("companies")}>Companies</Button>
      <Button aria-pressed={view==="roles"} variant={view==="roles"?"default":"outline"} onClick={()=>setView("roles")}>Roles by account</Button>
      <Button aria-pressed={view==="limits"} variant={view==="limits"?"default":"outline"} onClick={()=>setView("limits")}>Company limits</Button>
    </div>
    {view==="roles"?<SourcingRoleFilters initialAccountId={accountId}/>:view==="limits"?<SourcingCompanyLimits/>:<>
    <label htmlFor="blocked-companies">Blocked companies · one company per line</label>
    <p className="form-hint">Applies to every account.</p>
    <textarea id="blocked-companies" rows={10} maxLength={201000} value={draft ?? query.data?.companies.join("\n") ?? ""} onChange={e=>{setDraft(e.target.value);save.reset()}} disabled={query.isPending || save.isPending} placeholder={"Company One\nCompany Two"} style={{width:"100%",padding:12,background:"var(--background)",color:"var(--foreground)",border:"1px solid var(--border)",borderRadius:6}} />
    {(query.error || save.error) && <p role="alert" className="inline-error">{(query.error || save.error)?.message}</p>}
    {save.isSuccess && draft === null && <p role="status">Company filters saved.</p>}
    <Button disabled={query.isPending || query.isError || save.isPending} onClick={()=>save.mutate()}>{save.isPending ? "Saving…" : "Save company filters"}</Button>
    </>}
  </DialogContent>
}
